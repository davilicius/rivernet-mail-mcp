'use strict';

const {createHash, createHmac, timingSafeEqual} = require('node:crypto');
const {compose,payloadHash,createIdempotencyStore,decodeInlineAttachment,MAX_FILE,MAX_DECODED,MAX_FILES} = require('./outbound.cjs');
const {prepareSignature}=require('./signature.cjs');

class MailError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function calendarDate(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new MailError('BAD_DATE', `Invalid ${field} date; use YYYY-MM-DD`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(+date) || date.toISOString().slice(0,10) !== value) throw new MailError('BAD_DATE', `Invalid ${field} calendar date`);
  return value;
}

function parseQuery(query) {
  if (query === undefined || query === '') return {};
  if (typeof query !== 'string' || query.length > 512 || /[\x00-\x1f]/.test(query)) throw new MailError('BAD_QUERY', 'Invalid query');
  const tokens=[]; let token=''; let quoted=false;
  for (const char of query.trim()) {
    if (char === '"') { quoted=!quoted; continue; }
    if (/\s/.test(char) && !quoted) { if (token) {tokens.push(token);token='';} }
    else token+=char;
  }
  if (quoted || !token && !tokens.length) throw new MailError('BAD_QUERY', 'Unclosed or empty query');
  if (token) tokens.push(token);
  if (tokens.length > 12) throw new MailError('BAD_QUERY', 'Query has too many terms');
  const out={};
  for (const term of tokens) {
    const pos=term.indexOf(':');
    if (pos < 0) {
      if (!term || /[():]/.test(term) || /^(-|OR$|AND$|NOT$)/i.test(term) || out.freeText) throw new MailError('BAD_QUERY', 'Use one free-text term; Boolean operators are not supported');
      out.freeText=term;
      continue;
    }
    const field=term.slice(0,pos).toLowerCase(); const value=term.slice(pos+1);
    if (!value || !['from','to','subject','after','before','is'].includes(field)) throw new MailError('BAD_QUERY', `Unsupported query operator: ${field || '?'}`);
    if (field === 'is') {
      const mapping={unread:['unread',true],read:['unread',false],starred:['flagged',true]};
      const mapped=mapping[value.toLowerCase()];
      if (!mapped || Object.hasOwn(out,mapped[0])) throw new MailError('BAD_QUERY','Unsupported or duplicate is: operator');
      out[mapped[0]]=mapped[1];
    } else {
      if (Object.hasOwn(out,field) || value.length > 256 || /[\x00-\x1f]/.test(value)) throw new MailError('BAD_QUERY','Duplicate or invalid query operator');
      out[field]=value;
    }
  }
  return out;
}

function searchFilters(input) {
  const filters={};
  for (const field of ['from','to','cc','subject','text','after','before','unread','flagged']) {
    if (input[field] === undefined) continue;
    const value=input[field];
    if (['unread','flagged'].includes(field) ? typeof value !== 'boolean' : typeof value !== 'string' || !value || value.length > 256 || /[\x00-\x1f]/.test(value)) {
      throw new MailError('BAD_QUERY',`Invalid ${field} filter`);
    }
    filters[field]=value;
  }
  const parsed=parseQuery(input.query);
  for (const [field,value] of Object.entries(parsed)) {
    if (Object.hasOwn(filters,field)) throw new MailError('BAD_QUERY',`Duplicate ${field} filter`);
    filters[field]=value;
  }
  for (const field of ['after','before']) if (filters[field]) calendarDate(filters[field],field);
  if (filters.after && filters.before && filters.after >= filters.before) throw new MailError('BAD_DATE','after must precede before');
  return filters;
}

function credentialIdentity(credential) {
  if (!credential || typeof credential.host !== 'string' || !credential.host ||
      typeof credential.user !== 'string' || !credential.user ||
      typeof credential.password !== 'string' || !credential.password) {
    throw new MailError('NOT_CONFIGURED', 'Select a complete IMAP credential in n8n');
  }
  const port = Number(credential.port || 993);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || credential.secure !== true) {
    throw new MailError('NOT_CONFIGURED', 'IMAP credential must use a valid port and SSL/TLS');
  }
  const identity = `${credential.host.toLowerCase()}\0${port}\0${credential.user.toLowerCase()}`;
  const accountId = createHash('sha256').update(identity).digest('hex');
  const key = createHmac('sha256', credential.password).update(`rivernet-mail-ref-v1\0${identity}`).digest();
  return {accountId, key};
}

function same(a, b) {
  const x = Buffer.from(a || ''); const y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}

function folderFrom(input) {
  const folder = input.folder ?? 'INBOX';
  if (typeof folder !== 'string' || !folder || folder.length > 255 || /[\x00-\x1f]/.test(folder)) {
    throw new MailError('BAD_FOLDER', 'Invalid folder');
  }
  return folder;
}

function mailboxAddress(value) {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@<>\x00-\x1f]+@[^\s@<>\x00-\x1f]+\.[^\s@<>\x00-\x1f]+$/.test(value)) {
    throw new MailError('BAD_ADDRESS', 'Invalid email address');
  }
  return value;
}

function recipients(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 10) {
    throw new MailError('BAD_ADDRESS', 'Use 1–10 recipient addresses');
  }
  return values.map(mailboxAddress);
}

function smtpIdentity(imap, smtp) {
  if (!smtp || typeof smtp.host !== 'string' || !smtp.host ||
      typeof smtp.user !== 'string' || !smtp.user ||
      typeof smtp.password !== 'string' || !smtp.password) {
    throw new MailError('NOT_CONFIGURED', 'Select a personal SMTP credential in n8n');
  }
  const port=Number(smtp.port || 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      (smtp.secure !== true && smtp.disableStartTls === true) ||
      smtp.user.toLowerCase() !== imap.user.toLowerCase()) {
    throw new MailError('NOT_CONFIGURED', 'SMTP must use TLS and the same mailbox user as IMAP');
  }
  return {host:smtp.host,port,secure:smtp.secure === true,user:mailboxAddress(smtp.user),password:smtp.password,
    hostName:smtp.hostName};
}

function cleanSubject(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\r\n\x00]/.test(value)) {
    throw new MailError('BAD_SUBJECT', 'Invalid subject');
  }
  return value.trim();
}

function cleanText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 50000 || value.includes('\0')) {
    throw new MailError('BAD_BODY', 'Invalid message body');
  }
  return value;
}

function threadIds(meta) {
  const prior=Array.isArray(meta.references) ? meta.references :
    typeof meta.references==='string' ? meta.references.match(/<[^<>\r\n\x00]{1,250}>/g) || [] : [];
  const candidates=[...prior,meta.messageId];
  const ids=candidates.filter(value=>typeof value==='string' && /^<[^<>\r\n\x00]{1,250}>$/.test(value));
  if (!ids.includes(meta.messageId)) throw new MailError('BAD_THREAD','Original message has no valid Message-ID');
  return ids.slice(-20);
}

function createMailboxService({credential, adapter, smtpCredential, mailer, idempotencyStore=createIdempotencyStore()}) {
  const {accountId, key} = credentialIdentity(credential);
  const account = {imap: credential};
  function seal(folder, validity, uid) {
    const body = Buffer.from(JSON.stringify({a:accountId,f:folder,v:String(validity),u:uid})).toString('base64url');
    return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
  }
  function unseal(ref, folder, validity) {
    if (typeof ref !== 'string' || ref.length > 2048) throw new MailError('BAD_REFERENCE', 'Invalid message reference');
    const [body, mac, extra] = ref.split('.');
    if (!body || !mac || extra || !same(mac, createHmac('sha256', key).update(body).digest('base64url'))) {
      throw new MailError('BAD_REFERENCE', 'Invalid message reference');
    }
    let value;
    try { value = JSON.parse(Buffer.from(body, 'base64url').toString()); }
    catch { throw new MailError('BAD_REFERENCE', 'Invalid message reference'); }
    if (value.a !== accountId || value.f !== folder || value.v !== String(validity) ||
        !Number.isSafeInteger(value.u) || value.u < 1) {
      throw new MailError('BAD_REFERENCE', 'Stale or foreign message reference');
    }
    return value.u;
  }
  function cursorSeal(value) {
    const body=Buffer.from(JSON.stringify({kind:'search-cursor-v1',a:accountId,...value})).toString('base64url');
    return `${body}.${createHmac('sha256',key).update(body).digest('base64url')}`;
  }
  function cursorOpen(cursor, folder, hash) {
    if (typeof cursor !== 'string' || cursor.length > 2048) throw new MailError('BAD_CURSOR','Invalid search cursor');
    const [body,mac,extra]=cursor.split('.');
    if (!body || !mac || extra || !same(mac,createHmac('sha256',key).update(body).digest('base64url'))) throw new MailError('BAD_CURSOR','Invalid search cursor');
    let value;
    try { value=JSON.parse(Buffer.from(body,'base64url').toString()); }
    catch { throw new MailError('BAD_CURSOR','Invalid search cursor'); }
    if (value.kind !== 'search-cursor-v1' || value.a !== accountId || value.f !== folder || value.q !== hash ||
        !Number.isSafeInteger(value.h) || value.h < 0 || !Number.isSafeInteger(value.p) || value.p < 1 ||
        !Number.isSafeInteger(value.t) || value.t < 0) throw new MailError('BAD_CURSOR','Foreign or incompatible search cursor');
    return value;
  }
  async function execute(operation, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new MailError('BAD_INPUT', 'Invalid input');
    if (operation === 'folders') return adapter.folders(account);
    if (operation === 'profile') return {mailbox:credential.user,provider:'IMAP/SMTP',
      tools:['folders','folder_counts','profile','search','read','batch_read','thread','attachment','send','reply'],
      limits:{searchPage:100,batchRead:20,batchRawBytes:16*1024*1024,messageBytes:8*1024*1024,
        attachmentBytes:5*1024*1024},note:'Mailbox is fixed by n8n credentials; no account selector.'};
    const folder = folderFrom(input);
    if (operation === 'folder_counts') return adapter.folderCounts(account,folder);
    if (operation === 'search') {
      const limit = input.limit === undefined ? 25 : input.limit;
      const offset = input.offset === undefined ? 0 : input.offset;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 10000) {
        throw new MailError('BAD_PAGE', 'Limit must be 1–100 and offset 0–10000');
      }
      if (input.cursor && input.offset !== undefined) throw new MailError('BAD_PAGE','Do not combine cursor and offset');
      const filters=searchFilters(input);
      const filterHash=createHash('sha256').update(JSON.stringify(filters)).digest('base64url');
      const cursor=input.cursor ? cursorOpen(input.cursor,folder,filterHash) : null;
      const found = await adapter.search(account, folder, filters);
      if (cursor && String(found.uidValidity) !== cursor.v) throw new MailError('BAD_CURSOR','Folder UIDVALIDITY changed; restart search');
      const uids = found.uids.filter(uid=>Number.isSafeInteger(uid) && uid > 0 && (!cursor || uid <= cursor.h)).sort((a,b) => b-a);
      const total=uids.length;
      const top=cursor ? cursor.h : (uids[0] || 0);
      const eligible=cursor ? uids.filter(uid=>uid < cursor.p) : uids;
      const start=cursor ? 0 : offset;
      const page=eligible.slice(start,start+limit);
      const summaries = await adapter.summaries(account, folder, page);
      if (String(summaries.uidValidity) !== String(found.uidValidity)) throw new MailError('STALE_MAILBOX', 'Folder changed during search; retry');
      const last=page.at(-1);
      const hasMore=eligible.length > start+page.length;
      const warnings=[];
      if (input.offset !== undefined) warnings.push('Legacy offset pages can shift when messages arrive or disappear; use nextCursor.');
      if (cursor && cursor.t !== total) warnings.push('Matching messages changed since the first page; total is recalculated.');
      if (summaries.items.length !== page.length) warnings.push('Some messages disappeared between search and summary fetch.');
      return {items:summaries.items.map(({uid,...rest}) => ({...rest,ref:seal(folder,found.uidValidity,uid)})),
        nextOffset:!cursor && offset + page.length < uids.length ? offset + page.length : null,
        nextCursor:hasMore && last ? cursorSeal({f:folder,v:String(found.uidValidity),q:filterHash,h:top,p:last,t:cursor?.t ?? total}) : null,
        hasMore,total,totalMode:'current matching messages within initial UID ceiling',
        pagination:input.offset === undefined ? 'cursor' : 'legacy-offset',warnings,truncated:summaries.items.length !== page.length};
    }
    if (operation === 'batch_read') {
      const refs=input.refs;
      if (!Array.isArray(refs) || refs.length < 1 || refs.length > 20) throw new MailError('BAD_BATCH','Use 1–20 references');
      const validity=await adapter.uidValidity(account,folder);
      const items=[]; let used=0; let stopped=false;
      for (const ref of refs) {
        if (stopped) {items.push({ref,error:{code:'BATCH_LIMIT',message:'Aggregate 16 MiB raw-message limit reached'}});continue;}
        try {
          const uid=unseal(ref,folder,validity);
          const message=await adapter.read(account,folder,uid,validity,16*1024*1024-used);
          used+=message.rawBytes || Buffer.byteLength(message.text || '');
          if (used > 16*1024*1024) {stopped=true;items.push({ref,error:{code:'BATCH_LIMIT',message:'Aggregate 16 MiB raw-message limit reached'}});}
          else items.push({ref,message});
        } catch (error) {
          if (!(error instanceof MailError)) throw error;
          if (error.code === 'BATCH_LIMIT') stopped=true;
          items.push({ref,error:{code:error.code,message:error.message}});
        }
      }
      return {items,partial:items.some(item=>item.error),truncated:stopped,rawBytes:used};
    }
    if (operation === 'thread') {
      const limit=input.limit === undefined ? 20 : input.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new MailError('BAD_PAGE','Thread limit must be 1–50');
      const validity=await adapter.uidValidity(account,folder);
      const uid=unseal(input.ref,folder,validity);
      const result=await adapter.thread(account,folder,uid,validity,limit);
      return {...result,items:result.items.map(({uid,uidValidity,folder:mailFolder,...rest})=>
        ({...rest,folder:mailFolder,ref:seal(mailFolder,uidValidity,uid)}))};
    }
    if (operation === 'read' || operation === 'attachment') {
      const validity = await adapter.uidValidity(account, folder);
      const uid = unseal(input.ref, folder, validity);
      if (operation === 'read') return adapter.read(account, folder, uid, validity);
      if (typeof input.part !== 'string' || !/^[1-9][0-9]*(\.[1-9][0-9]*)*$/.test(input.part)) {
        throw new MailError('BAD_PART', 'Invalid attachment part');
      }
      const ranged=input.offset !== undefined || input.length !== undefined;
      if (ranged && (input.offset === undefined || input.length === undefined))
        throw new MailError('BAD_RANGE','Provide both offset and length in decoded bytes');
      return adapter.attachment(account, folder, uid, input.part, validity,
        ranged ? {offset:input.offset,length:input.length} : undefined);
    }
    if (operation === 'send' || operation === 'reply') {
      const smtp=smtpIdentity(credential,smtpCredential);
      if (!mailer) throw new MailError('NOT_CONFIGURED','SMTP transport unavailable');
      const text=cleanText(input.text);
      const cc=[];const seenCc=new Set();
      for (const address of input.cc || []) {
        const value=mailboxAddress(address),key=value.toLowerCase();
        if (!seenCc.has(key)) {cc.push(value);seenCc.add(key);}
      }
      if (!Array.isArray(input.cc || []) || (input.cc || []).length>10) throw new MailError('BAD_ADDRESS','Use at most 10 CC addresses');
      if (input.idempotencyKey!==undefined && (typeof input.idempotencyKey!=='string' ||
          !/^[A-Za-z0-9_-]{8,128}$/.test(input.idempotencyKey)))
        throw new MailError('BAD_KEY','idempotencyKey must be 8–128 URL-safe characters');
      if (input.dryRun!==undefined && typeof input.dryRun!=='boolean') throw new MailError('BAD_INPUT','dryRun must be boolean');
      if (input.saveSent!==undefined && typeof input.saveSent!=='boolean') throw new MailError('BAD_INPUT','saveSent must be boolean');
      if (input.signatureMode!==undefined && !['auto','full','compact','none'].includes(input.signatureMode))
        throw new MailError('BAD_SIGNATURE_MODE','signatureMode must be auto, full, compact or none');
      let to,subject,inReplyTo,references;
      if (operation === 'send') {
        to=recipients(input.to);subject=cleanSubject(input.subject);
      } else {
        const folder=folderFrom(input);
        const validity=await adapter.uidValidity(account,folder);
        const uid=unseal(input.ref,folder,validity);
        const original=await adapter.replyMetadata(account,folder,uid,validity);
        const ids=threadIds(original);
        to=recipients([original.replyTo || original.from]);
        subject=cleanSubject(input.subject || (/^re:/i.test(original.subject || '') ? original.subject : `Re: ${original.subject || '(no subject)'}`));
        inReplyTo=original.messageId;references=ids;
      }
      const toSet=new Set(to.map(value=>value.toLowerCase()));
      const cleanCc=cc.filter(value=>!toSet.has(value.toLowerCase()));
      const specs=input.attachments || [];
      if (!Array.isArray(specs) || specs.length>MAX_FILES) throw new MailError('BAD_ATTACHMENT','Use at most 10 attachments');
      const attachments=[];const details=[];const seenParts=new Set();let total=0;
      for (const spec of specs) {
        if (spec && typeof spec==='object' && !Array.isArray(spec) &&
            (Object.hasOwn(spec,'filename') || Object.hasOwn(spec,'contentType') ||
             Object.hasOwn(spec,'contentBase64') || Object.hasOwn(spec,'sha256'))) {
          let item;
          try { item=decodeInlineAttachment(spec,MAX_DECODED-total); }
          catch (error) { throw new MailError(error.code || 'BAD_ATTACHMENT',error.message); }
          total+=item.bytes.length;
          attachments.push({filename:item.filename,content:item.bytes,contentType:item.type});
          details.push({filename:item.filename,type:item.type,size:item.bytes.length,sha256:item.sha256});
          continue;
        }
        if (!spec || typeof spec!=='object' || Array.isArray(spec) ||
            !/^[1-9][0-9]*(\.[1-9][0-9]*)*$/.test(spec.part || '') ||
            typeof spec.ref!=='string' || Object.keys(spec).some(key=>!['ref','part','folder'].includes(key)))
          throw new MailError('BAD_ATTACHMENT','Use signed ref, MIME part and optional folder only');
        const attachmentFolder=folderFrom(spec);
        const dedupe=attachmentFolder+'\0'+spec.ref+'\0'+spec.part;
        if (seenParts.has(dedupe)) throw new MailError('BAD_ATTACHMENT','Duplicate attachment part');
        seenParts.add(dedupe);
        const validity=await adapter.uidValidity(account,attachmentFolder);
        const uid=unseal(spec.ref,attachmentFolder,validity);
        const item=await adapter.attachmentBytes(account,attachmentFolder,uid,spec.part,validity,
          Math.min(MAX_FILE,MAX_DECODED-total));
        if (!Buffer.isBuffer(item.bytes) || item.bytes.length>MAX_FILE || (total+=item.bytes.length)>MAX_DECODED)
          throw new MailError('MIME_LIMIT','Decoded attachments exceed 24 MiB total or 20 MiB per file');
        attachments.push({filename:item.filename,content:item.bytes,contentType:item.type});
        details.push({folder:attachmentFolder,ref:spec.ref,part:spec.part,filename:item.filename,
          type:item.type,size:item.bytes.length,sha256:createHash('sha256').update(item.bytes).digest('hex')});
      }
      const saveSent=input.saveSent!==false;
      let signature;
      try { signature=prepareSignature({account:smtp.user,operation,mode:input.signatureMode,body:text}); }
      catch (error) { throw new MailError(error.code || 'BAD_SIGNATURE_MODE',error.message); }
      if (signature.inlineAttachment) {
        total+=signature.inlineAttachment.content.length;
        if (total>MAX_DECODED) throw new MailError('MIME_LIMIT','Decoded attachments including signature logo exceed 24 MiB');
        attachments.push(signature.inlineAttachment);
      }
      const message={from:smtp.user,to,cc:cleanCc,subject,text:signature.text,
        ...(signature.html ? {html:signature.html} : {}),
        ...(inReplyTo ? {inReplyTo,references} : {}),attachments};
      const built=await compose(message);
      const hash=payloadHash(message,details,saveSent,signature.identity);
      if (input.dryRun===true) return {accepted:false,rejected:false,sent:false,dryRun:true,messageId:null,
        from:smtp.user,to,cc:cleanCc,subject,attachments:details.map(({ref,...safe})=>safe),
        decodedAttachmentBytes:total,mimeBytes:built.raw.length,signature:signature.metadata,
        sentCopy:{status:'not_attempted'}};
      let reservation;
      if (input.idempotencyKey) {
        reservation=await idempotencyStore.reserve(accountId,input.idempotencyKey,hash);
        if (['sent','rejected'].includes(reservation.state)) return {...reservation.result,replayed:true};
        if (reservation.state==='unknown') return {accepted:false,rejected:false,sent:false,messageId:null,
          delivery:'unknown',sentCopy:{status:'not_attempted'},replayed:true};
      }
      let sent;
      try { sent=await mailer.send(smtp,{...message,raw:built.raw,
        envelope:{from:smtp.user,to:[...to,...cleanCc]}}); }
      catch (error) {
        const rejected=error?.code==='SMTP_REJECTED';
        const result={accepted:false,rejected,sent:false,messageId:null,
          delivery:rejected ? 'rejected' : 'unknown',sentCopy:{status:'not_attempted'}};
        if (rejected && reservation?.file) await idempotencyStore.finish(reservation.file,hash,result);
        return result;
      }
      if (!sent?.sent) return {accepted:false,rejected:false,sent:false,messageId:null,delivery:'unknown',
        sentCopy:{status:'not_attempted'}};
      let sentCopy={status:'skipped'};
      if (saveSent) {
        try {
          const copy=await adapter.saveSent(account,built.raw);
          sentCopy={status:copy.status,folder:copy.folder || null,uid:copy.uid || null,
            ref:copy.uid && copy.uidValidity ? seal(copy.folder,copy.uidValidity,copy.uid) : null};
        } catch { sentCopy={status:'failed'}; }
      }
      const result={accepted:true,rejected:false,sent:true,messageId:sent.messageId || built.messageId,
        delivery:'accepted',sentCopy,replayed:false};
      if (reservation?.file) await idempotencyStore.finish(reservation.file,hash,result);
      return result;
    }
    throw new MailError('BAD_OPERATION', 'Unsupported mail operation');
  }
  return {execute};
}

module.exports = {MailError, createMailboxService,mailboxAddress,smtpIdentity,calendarDate,parseQuery,searchFilters};
