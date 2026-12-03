'use strict';

const {ImapFlow} = require('imapflow');
const {simpleParser} = require('mailparser');
const {createHash} = require('node:crypto');
const {MailError,calendarDate} = require('./mail-core.cjs');

const MAX_MESSAGE = 8 * 1024 * 1024;
const MAX_ATTACHMENT = 5 * 1024 * 1024;
const TEXT_PART_MAX = 512 * 1024;
const ATTACHMENT_CHUNK_MAX = 128 * 1024;
const ATTACHMENT_OFFSET_MAX = 64 * 1024 * 1024;

async function collect(stream, cap) {
  if (!stream) throw new MailError('NOT_FOUND','Message part no longer exists');
  const chunks=[]; let size=0;
  for await (const chunk of stream) {
    size+=chunk.length;
    if (size > cap) { stream.destroy?.(); throw new MailError('TOO_LARGE','Message part exceeded download limit'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

function createImapAdapter({makeClient = options => new ImapFlow(options)} = {}) {
  function client(account) {
    const c = account.imap;
    return makeClient({host:c.host,port:Number(c.port || 993),secure:true,
      auth:{user:c.user,pass:c.password},logger:false,
      connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,
      tls:{rejectUnauthorized:true}});
  }
  async function withClient(account, fn) {
    const imap = client(account);
    try { await imap.connect(); return await fn(imap); }
    catch (error) {
      if (error instanceof MailError) throw error;
      const code=String(error?.code || 'unknown');
      throw new MailError('IMAP_ERROR', `IMAP operation failed (${/^[A-Z0-9_]{1,30}$/.test(code) ? code : 'unknown'})`);
    }
    finally { try { await imap.logout(); } catch {} }
  }
  function withMailbox(account, folder, fn) {
    return withClient(account, async imap => {
      const box = await imap.mailboxOpen(folder, {readOnly:true});
      return fn(imap, box);
    });
  }
  function addresses(items) { return (items || []).map(x => x.address).filter(Boolean); }
  function summary(message) {
    return {uid:message.uid,subject:message.envelope?.subject || '',
      from:addresses(message.envelope?.from),to:addresses(message.envelope?.to),
      cc:addresses(message.envelope?.cc),replyTo:addresses(message.envelope?.replyTo),
      date:message.envelope?.date?.toISOString?.() || null,
      messageId:message.envelope?.messageId || null,
      unread:!message.flags?.has('\\Seen'),flagged:!!message.flags?.has('\\Flagged'),
      flags:[...(message.flags || [])],size:message.size};
  }
  function parts(node, output = [], depth = 0, state = {visited:0}) {
    if (!node) return output;
    if (depth > 20 || ++state.visited > 200 || output.length > 100) throw new MailError('MIME_LIMIT','Message MIME structure is too complex');
    if (node.part && (node.disposition === 'attachment' || node.disposition === 'inline' && node.id ||
        node.dispositionParameters?.filename || node.parameters?.name)) {
      output.push({part:node.part,filename:node.dispositionParameters?.filename || node.parameters?.name || 'attachment',
        type:node.type,size:node.size});
    }
    for (const child of node.childNodes || []) parts(child, output, depth+1, state);
    if (output.length > 100) throw new MailError('MIME_LIMIT','Message has too many attachments');
    return output;
  }
  function messageIds(value) {
    const source=Array.isArray(value) ? value.join(' ') : String(value || '');
    return source.match(/<[^<>\r\n\x00]{1,250}>/g) || [];
  }
  function textParts(node, out=[], depth=0, state={visited:0}, attached=false) {
    if (!node) return out;
    if (depth > 20 || ++state.visited > 200) throw new MailError('MIME_LIMIT','Message MIME structure is too complex');
    attached ||= node.disposition === 'attachment';
    // ImapFlow leaves a single-part message's root unnumbered. Its download('1')
    // handles that case as BODY.PEEK[TEXT], without fetching the whole source.
    const part=node.part || (depth===0 && !node.childNodes?.length ? '1' : null);
    if (!attached && ['text/plain','text/html'].includes(node.type?.toLowerCase()) && part)
      out.push(part===node.part ? node : {...node,part});
    if (node.type?.toLowerCase()==='message/rfc822') attached=true;
    for (const child of node.childNodes || []) textParts(child,out,depth+1,state,attached);
    return out;
  }
  return {
    folders(account) { return withClient(account, async imap => {
      const folders=[];
      for (const entry of await imap.list()) folders.push({path:entry.path,name:entry.name,specialUse:entry.specialUse || null});
      return {folders};
    }); },
    folderCounts(account, folder) { return withClient(account, async imap => {
      const status=await imap.status(folder,{messages:true,unseen:true,uidValidity:true});
      if (!status || !Number.isSafeInteger(status.messages) || !Number.isSafeInteger(status.unseen)) throw new MailError('IMAP_ERROR','Folder STATUS did not return reliable counts');
      return {folder,messages:status.messages,unread:status.unseen,uidValidity:String(status.uidValidity || ''),source:'IMAP STATUS'};
    }); },
    search(account, folder, q) { return withMailbox(account, folder, async (imap,box) => {
      const criteria={};
      for (const field of ['from','to','cc','subject']) {
        if (q[field]) criteria[field]=String(q[field]).slice(0,256);
      }
      if (q.text) criteria.body=String(q.text).slice(0,256);
      if (q.freeText) criteria.text=String(q.freeText).slice(0,256);
      for (const [input,criterion] of [['after','since'],['before','before']]) {
        if (q[input]) criteria[criterion]=new Date(`${calendarDate(q[input],input)}T00:00:00.000Z`);
      }
      if (typeof q.unread === 'boolean') criteria.seen=!q.unread;
      if (typeof q.flagged === 'boolean') criteria.flagged=q.flagged;
      if (!Object.keys(criteria).length) criteria.all=true;
      return {uidValidity:box.uidValidity,uids:await imap.search(criteria,{uid:true}) || []};
    }); },
    summaries(account, folder, uids) { return withMailbox(account, folder, async (imap,box) => {
      const items=[];
      for (const uid of uids) {
        const message=await imap.fetchOne(uid,{envelope:true,flags:true,size:true},{uid:true});
        if (message) items.push(summary(message));
      }
      return {uidValidity:box.uidValidity,items};
    }); },
    uidValidity(account, folder) { return withMailbox(account, folder, async (_imap,box) => box.uidValidity); },
    read(account, folder, uid, validity, budget = MAX_MESSAGE) { return withMailbox(account, folder, async (imap,box) => {
      if (String(box.uidValidity) !== String(validity)) throw new MailError('BAD_REFERENCE', 'Stale message reference');
      const message=await imap.fetchOne(uid,{envelope:true,flags:true,size:true,bodyStructure:true},{uid:true});
      if (!message) throw new MailError('NOT_FOUND', 'Message no longer exists');
      const headers=await imap.fetchOne(uid,{headers:['TO','CC','REPLY-TO','MESSAGE-ID','IN-REPLY-TO','REFERENCES']},{uid:true});
      if (!headers?.headers || headers.headers.length > 32768) throw new MailError('TOO_LARGE','Message headers unavailable or exceed 32 KiB');
      if (headers.headers.length >= budget) throw new MailError('BATCH_LIMIT','Aggregate 16 MiB raw-message limit reached');
      const parsed=await simpleParser(headers.headers,{skipHtmlToText:true,skipTextToHtml:true});
      const candidates=textParts(message.bodyStructure);
      const plain=candidates.find(item=>item.type.toLowerCase()==='text/plain');
      const htmlPart=candidates.find(item=>item.type.toLowerCase()==='text/html');
      let chosen=plain || htmlPart;
      let body=Buffer.alloc(0); let text=''; let downloadedBytes=0;
      async function downloadTextPart(item) {
        const textCap=Math.min(TEXT_PART_MAX,budget-headers.headers.length-downloadedBytes);
        if (textCap < 1) throw new MailError('BATCH_LIMIT','Aggregate 16 MiB raw-message limit reached');
        const result=await imap.download(uid,item.part,{uid:true,maxBytes:textCap+1,binary:true});
        const bytes=await collect(result.content,textCap+1);
        downloadedBytes+=bytes.length;
        if (bytes.length > textCap && textCap < TEXT_PART_MAX)
          throw new MailError('BATCH_LIMIT','Aggregate 16 MiB raw-message limit reached');
        return bytes;
      }
      if (chosen) {
        body=await downloadTextPart(chosen);
        if (chosen===plain) text=body.toString('utf8');
        // Some multipart/alternative messages contain an empty placeholder plain part.
        // Fetch HTML only then; never download the full message or its attachments.
        if (chosen===plain && !text.trim() && htmlPart) {
          chosen=htmlPart;
          body=await downloadTextPart(chosen);
        }
        if (chosen===htmlPart) {
          const html=await simpleParser(Buffer.concat([Buffer.from('Content-Type: text/html; charset=utf-8\r\n\r\n'),body]),
            {skipHtmlToText:false,skipTextToHtml:true});
          text=html.text || '';
        }
      }
      const {uid:unused,...safeSummary}=summary(message);
      return {...safeSummary,to:addresses(parsed.to?.value).length ? addresses(parsed.to?.value) : safeSummary.to,
        cc:addresses(parsed.cc?.value).length ? addresses(parsed.cc?.value) : safeSummary.cc,
        replyTo:addresses(parsed.replyTo?.value),messageId:parsed.messageId || safeSummary.messageId,
        inReplyTo:parsed.inReplyTo || null,references:messageIds(parsed.references),
        text:text.slice(0,100000),textTruncated:body.length > TEXT_PART_MAX || text.length > 100000,
        htmlAvailable:candidates.some(item=>item.type.toLowerCase()==='text/html'),
        rawBytes:headers.headers.length+downloadedBytes,bodyPart:chosen?.part || null,
        bodyPartial:body.length > TEXT_PART_MAX,messageBytes:message.size,
        attachments:parts(message.bodyStructure)};
    }); },
    thread(account, folder, uid, validity, limit) {
      return (async () => {
        const listing=await this.folders(account);
        const sent=listing.folders.find(item=>item.specialUse === '\\Sent')?.path;
        const paths=[...new Set(['INBOX',sent].filter(Boolean))];
        if (!paths.includes(folder)) throw new MailError('BAD_FOLDER','Thread supports INBOX and the discovered Sent folder only');
        const anchor=await this.replyMetadata(account,folder,uid,validity);
        const anchorId=anchor.messageId;
        if (!/^<[^<>\r\n\x00]{1,250}>$/.test(anchorId || '')) throw new MailError('BAD_THREAD','Original message lacks a valid Message-ID');
        const root=messageIds(anchor.references)[0] || anchorId;
        const items=[]; let truncated=false;
        for (const path of paths) {
          const result=await withMailbox(account,path,async(imap,box)=>{
            const found=new Set();
            for (const header of ['Message-ID','References','In-Reply-To']) {
              for (const number of await imap.search({header:{[header]:root}},{uid:true}) || []) found.add(number);
            }
            if (path===folder) found.add(uid);
            const candidates=[...found].filter(Number.isSafeInteger).sort((a,b)=>a-b);
            if (candidates.length > 200) truncated=true;
            const matched=[];
            for (const number of candidates.slice(0,200)) {
              const message=await imap.fetchOne(number,{envelope:true,flags:true,size:true,headers:['MESSAGE-ID','REFERENCES','IN-REPLY-TO']},{uid:true});
              if (!message?.headers) continue;
              if (message.headers.length > 32768) throw new MailError('TOO_LARGE','Thread headers exceed 32 KiB');
              const parsed=await simpleParser(message.headers,{skipHtmlToText:true,skipTextToHtml:true});
              const ids=[parsed.messageId,...messageIds(parsed.references),...messageIds(parsed.inReplyTo)];
              if (number===uid && path===folder || ids.includes(root)) matched.push({...summary(message),folder:path,uidValidity:String(box.uidValidity)});
            }
            return matched;
          });
          items.push(...result);
        }
        items.sort((a,b)=>String(a.date || '').localeCompare(String(b.date || '')) || a.uid-b.uid);
        if (items.length > limit) truncated=true;
        return {rootMessageId:root,items:items.slice(0,limit),partial:true,truncated,
          warnings:[sent ? 'Header-linked messages were searched only in INBOX and Sent; other folders may contain more.' :
            'Sent folder was not discovered; only INBOX was searched.',...(truncated ? ['Thread candidate or result limit reached.'] : [])]};
      })();
    },
    replyMetadata(account, folder, uid, validity) { return withMailbox(account, folder, async (imap,box) => {
      if (String(box.uidValidity) !== String(validity)) throw new MailError('BAD_REFERENCE', 'Stale message reference');
      const message=await imap.fetchOne(uid,{headers:['MESSAGE-ID','REFERENCES','REPLY-TO','FROM','SUBJECT']},{uid:true});
      if (!message?.headers) throw new MailError('NOT_FOUND','Original message no longer exists');
      if (message.headers.length > 32768) throw new MailError('TOO_LARGE','Original headers exceed 32 KiB');
      const parsed=await simpleParser(message.headers,{skipHtmlToText:true,skipTextToHtml:true});
      return {messageId:parsed.messageId || null,references:parsed.references || [],
        replyTo:parsed.replyTo?.value?.[0]?.address || null,from:parsed.from?.value?.[0]?.address || null,
        subject:parsed.subject || ''};
    }); },
    attachment(account, folder, uid, part, validity, range) { return withMailbox(account, folder, async (imap,box) => {
      if (String(box.uidValidity) !== String(validity)) throw new MailError('BAD_REFERENCE', 'Stale message reference');
      const message=await imap.fetchOne(uid,{bodyStructure:true},{uid:true});
      if (!message) throw new MailError('NOT_FOUND', 'Message no longer exists');
      const info=parts(message.bodyStructure).find(item => item.part === part);
      if (!info) throw new MailError('NOT_FOUND', 'Attachment not found');
      if (!range) {
        if (info.size > MAX_ATTACHMENT) throw new MailError('TOO_LARGE','Attachment exceeds 5 MiB; use offset and length for chunks');
        const result=await imap.download(uid,part,{uid:true,maxBytes:MAX_ATTACHMENT+1,binary:true});
        const bytes=await collect(result.content,MAX_ATTACHMENT+1);
        if (bytes.length > MAX_ATTACHMENT) throw new MailError('TOO_LARGE','Attachment exceeds 5 MiB; use offset and length for chunks');
        return {filename:info.filename,type:info.type,size:bytes.length,base64:bytes.toString('base64')};
      }
      const {offset,length}=range;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > ATTACHMENT_OFFSET_MAX ||
          !Number.isSafeInteger(length) || length < 1 || length > ATTACHMENT_CHUNK_MAX)
        throw new MailError('BAD_RANGE','Use decoded-byte offset 0–64 MiB and length 1–128 KiB');
      let bytes,hasMore,totalBytes;
      if (imap.capabilities?.has('BINARY') && !imap.disableBinary) {
        // RFC 3516 partial offsets are decoded octets. Never apply offsets to MIME base64 text.
        const response=await imap.fetchOne(uid,{bodyParts:[{key:part,start:offset,maxLength:length+1}]},
          {uid:true,binary:true});
        const chunk=response?.bodyParts?.get(part);
        if (!response?.binaryParts?.has(part) || !Buffer.isBuffer(chunk) || chunk.length > length+1)
          throw new MailError('IMAP_ERROR','Server did not return a bounded decoded BINARY part');
        if (!chunk.length && offset > 0) throw new MailError('BAD_RANGE','Offset reached or exceeded attachment length');
        bytes=chunk.subarray(0,length);hasMore=chunk.length > length;
        totalBytes=hasMore ? null : offset+bytes.length;
      } else {
        // ImapFlow decodes base64/quoted-printable before applying maxBytes. Replaying from
        // the part start is slower on servers without BINARY but preserves exact byte offsets.
        const cap=offset+length+1;
        const result=await imap.download(uid,part,{uid:true,maxBytes:cap,binary:true});
        const decoded=await collect(result.content,cap);
        if (offset > decoded.length) throw new MailError('BAD_RANGE','Offset exceeds attachment length');
        const end=Math.min(decoded.length,offset+length);
        bytes=decoded.subarray(offset,end);hasMore=decoded.length > end;
        totalBytes=hasMore ? null : decoded.length;
      }
      return {filename:info.filename,type:info.type,offset,length:bytes.length,
        totalBytes,nextOffset:hasMore ? offset+bytes.length : null,hasMore,
        sha256:createHash('sha256').update(bytes).digest('hex'),base64:bytes.toString('base64')};
    }); },
    attachmentBytes(account,folder,uid,part,validity,maxBytes) { return withMailbox(account,folder,async(imap,box)=>{
      if (String(box.uidValidity)!==String(validity)) throw new MailError('BAD_REFERENCE','Stale message reference');
      const message=await imap.fetchOne(uid,{bodyStructure:true},{uid:true});
      if (!message) throw new MailError('NOT_FOUND','Attachment source no longer exists');
      const info=parts(message.bodyStructure).find(item=>item.part===part);
      if (!info) throw new MailError('NOT_FOUND','Attachment part not found');
      if (!Number.isSafeInteger(maxBytes) || maxBytes<1) throw new MailError('MIME_LIMIT','Attachment budget exhausted');
      if (typeof info.filename!=='string' || !info.filename || info.filename.length>255 ||
          /[\x00-\x1f\/\\]/.test(info.filename)) throw new MailError('BAD_ATTACHMENT','Unsafe MIME filename');
      const result=await imap.download(uid,part,{uid:true,maxBytes:maxBytes+1,binary:true,decodeText:false});
      const bytes=await collect(result.content,maxBytes+1);
      if (bytes.length>maxBytes) throw new MailError('MIME_LIMIT','Attachment exceeds decoded-byte limit');
      return {filename:info.filename,type:/^[\w.+-]+\/[\w.+-]+$/.test(info.type || '') ? info.type :
        'application/octet-stream',bytes};
    }); },
    saveSent(account,raw) { return withClient(account,async imap=>{
      const sent=(await imap.list()).find(item=>item.specialUse==='\\Sent')?.path;
      if (!sent) return {status:'unavailable'};
      const appended=await imap.append(sent,raw,['\\Seen']);
      if (!appended) throw new MailError('SENT_ERROR','Sent APPEND was not confirmed');
      return {status:'saved',folder:sent,uid:appended.uid || null,
        uidValidity:appended.uidValidity ? String(appended.uidValidity) : null};
    }); },
  };
}

module.exports = {createImapAdapter,MAX_MESSAGE,MAX_ATTACHMENT,TEXT_PART_MAX,ATTACHMENT_CHUNK_MAX};
