'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash,createHmac}=require('node:crypto');
const nodemailer=require('nodemailer');
function fail(code,message) { return Object.assign(new Error(message),{code}); }

const MAX_FILE=20*1024*1024;
const MAX_DECODED=24*1024*1024;
const MAX_MIME=36*1024*1024;
const MAX_FILES=10;
const MAX_BASE64=4*Math.ceil(MAX_FILE/3);

function decodeInlineAttachment(spec, remaining) {
  if (!spec || typeof spec!=='object' || Array.isArray(spec) ||
      Object.keys(spec).some(key=>!['filename','contentType','contentBase64','sha256'].includes(key)) ||
      typeof spec.filename!=='string' || !spec.filename || spec.filename.length>255 ||
      /[\x00-\x1f\x7f/\\]/.test(spec.filename) || spec.filename==='.' || spec.filename==='..' ||
      /^[a-z][a-z0-9+.-]*:/i.test(spec.filename) ||
      typeof spec.contentType!=='string' || spec.contentType.length>127 ||
      !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(spec.contentType) ||
      typeof spec.contentBase64!=='string' ||
      spec.contentBase64.length===0 || spec.contentBase64.length>MAX_BASE64 ||
      spec.contentBase64.length%4!==0 ||
      /[^A-Za-z0-9+/=]/.test(spec.contentBase64) ||
      (spec.contentBase64.includes('=') && spec.contentBase64.indexOf('=')<spec.contentBase64.length-2) ||
      (spec.sha256!==undefined && (typeof spec.sha256!=='string' || !/^[a-fA-F0-9]{64}$/.test(spec.sha256))))
    throw fail('BAD_ATTACHMENT','Invalid inline attachment metadata or base64');
  const padding=spec.contentBase64.endsWith('==') ? 2 : spec.contentBase64.endsWith('=') ? 1 : 0;
  const size=spec.contentBase64.length/4*3-padding;
  if (size>MAX_FILE || size>remaining) throw fail('MIME_LIMIT','Decoded attachments exceed 24 MiB total or 20 MiB per file');
  const bytes=Buffer.from(spec.contentBase64,'base64');
  if (bytes.length!==size || bytes.toString('base64')!==spec.contentBase64)
    throw fail('BAD_ATTACHMENT','Invalid or noncanonical base64');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  if (spec.sha256!==undefined && spec.sha256.toLowerCase()!==sha256)
    throw fail('BAD_ATTACHMENT','Attachment SHA-256 mismatch');
  return {filename:spec.filename,type:spec.contentType,bytes,sha256};
}

async function compose(message) {
  const transport=nodemailer.createTransport({streamTransport:true,buffer:true,newline:'unix'});
  try {
    const result=await transport.sendMail(message);
    if (!Buffer.isBuffer(result.message) || result.message.length>MAX_MIME)
      throw fail('MIME_LIMIT','Composed MIME exceeds 36 MiB');
    return {raw:result.message,messageId:result.messageId || null};
  } finally { transport.close(); }
}

function payloadHash(message,attachments,saveSent,signatureIdentity='none') {
  const hash=createHash('sha256');
  hash.update(JSON.stringify({from:message.from,to:message.to,cc:message.cc,subject:message.subject,
    text:message.text,htmlSha256:message.html ? createHash('sha256').update(message.html).digest('hex') : null,
    signatureIdentity,inReplyTo:message.inReplyTo,references:message.references,saveSent}));
  for (const item of attachments) hash.update(JSON.stringify({folder:item.folder,ref:item.ref,part:item.part,
    filename:item.filename,type:item.type,size:item.size,sha256:item.sha256}));
  return hash.digest('hex');
}

function createIdempotencyStore({directory=path.join(process.env.N8N_USER_FOLDER || '/var/lib/n8n/.n8n',
  'rivernet-mail-idempotency')}={}) {
  async function storeFile(accountKey,userKey) {
    const name=createHmac('sha256',accountKey).update('mail-send-idempotency-v1\0'+userKey).digest('hex');
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    const stat=await fs.stat(directory);
    if ((stat.mode & 0o077)!==0) throw fail('IDEMPOTENCY_STORE','Idempotency directory is not private');
    return path.join(directory,name+'.json');
  }
  async function read(file) {
    try { return JSON.parse(await fs.readFile(file,'utf8')); }
    catch (error) {
      if (error.code==='ENOENT') return null;
      return {state:'unknown',payloadHash:null};
    }
  }
  return {
    async reserve(accountKey,userKey,hash) {
      const file=await storeFile(accountKey,userKey);
      let handle;
      try {
        handle=await fs.open(file,'wx',0o600);
        await handle.writeFile(JSON.stringify({state:'unknown',payloadHash:hash,createdAt:new Date().toISOString()}));
        await handle.sync();
        const parent=await fs.open(path.dirname(file),'r');
        try { await parent.sync(); } finally { await parent.close(); }
      } catch (error) {
        if (error.code!=='EEXIST') throw error;
        const previous=await read(file);
        if (previous?.payloadHash && previous.payloadHash!==hash) throw fail('IDEMPOTENCY_CONFLICT','Key was used for different content');
        if (['sent','rejected'].includes(previous?.state) && previous.result)
          return {state:previous.state,result:previous.result};
        return {state:'unknown'};
      } finally { await handle?.close(); }
      return {state:'reserved',file};
    },
    async finish(file,hash,result) {
      const temporary=file+'.'+process.pid+'.tmp';
      const handle=await fs.open(temporary,'wx',0o600);
      try { await handle.writeFile(JSON.stringify({state:result.delivery==='rejected' ? 'rejected' : 'sent',
        payloadHash:hash,result}));await handle.sync(); }
      finally { await handle.close(); }
      await fs.rename(temporary,file);
      const directoryHandle=await fs.open(path.dirname(file),'r');
      try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    },
  };
}

module.exports={compose,payloadHash,createIdempotencyStore,decodeInlineAttachment,
  MAX_FILE,MAX_DECODED,MAX_MIME,MAX_FILES,MAX_BASE64};
