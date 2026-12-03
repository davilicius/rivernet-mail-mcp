'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');

const VERSION='rivernet-mail-template-v1';
const CID='rivernet-symbol-v1@rivernet.com.mx';
const LOGO=fs.readFileSync(path.join(__dirname,'assets','rivernet-symbol.png'));
const LOGO_SHA256=createHash('sha256').update(LOGO).digest('hex');
const WEB='https://www.rivernet.com.mx/';

function escapeHtml(value) {
  return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function bodyHtml(value) {
  return escapeHtml(value).replace(/ {2,}/g,spaces=>'&nbsp;'.repeat(spaces.length))
    .replace(/\r\n|\r|\n/g,'<br>');
}
function textSignature(account,mode) {
  return mode==='full' ? `Rivernet\n${account}\n${WEB}` : `Rivernet · ${account}`;
}
function stripKnownTail(value,account) {
  for (const mode of ['full','compact']) {
    const tail='\n\n-- \n'+textSignature(account,mode);
    if (value.endsWith(tail)) return value.slice(0,-tail.length);
  }
  return value;
}
function signatureHtml(mode,account) {
  const safeAccount=escapeHtml(account);
  const width=mode==='full'?45:30;
  const height=mode==='full'?35:23;
  const web=mode==='full' ? `<br><a href="${WEB}">www.rivernet.com.mx</a>` : '';
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border-top:2px solid #b8cbd2;margin-top:18px;"><tr>`+
    `<td style="padding:8px;background:#102b3d;"><img src="cid:${CID}" alt="Rivernet" width="${width}" height="${height}"></td>`+
    `<td style="padding:8px;font-family:Arial,Helvetica,sans-serif;color:#152c3b;"><strong>Rivernet</strong><br>`+
    `<a href="mailto:${safeAccount}">${safeAccount}</a>${web}</td></tr></table>`;
}
function prepareSignature({account,operation,mode='auto',body}) {
  if (!['auto','full','compact','none'].includes(mode))
    throw Object.assign(new Error('signatureMode must be auto, full, compact or none'),{code:'BAD_SIGNATURE_MODE'});
  const effective=mode==='auto' ? 'none' : mode;
  if (effective==='none') return {text:body,html:undefined,inlineAttachment:null,
    metadata:{mode:'none',version:null,html:null,htmlBytes:0,logo:null},identity:'none'};
  const cleanBody=stripKnownTail(body,account);
  const htmlFragment=signatureHtml(effective,account);
  const html=`<div style="font-family:Arial,Helvetica,sans-serif;word-break:break-word;">${bodyHtml(cleanBody)}</div>`+htmlFragment;
  const inlineAttachment={filename:'rivernet-symbol.png',content:LOGO,contentType:'image/png',
    contentDisposition:'inline',cid:CID};
  return {text:cleanBody+'\n\n-- \n'+textSignature(account,effective),html,inlineAttachment,
    metadata:{mode:effective,version:VERSION,html:htmlFragment,htmlBytes:Buffer.byteLength(html),
      logo:{filename:'rivernet-symbol.png',cid:CID,size:LOGO.length,sha256:LOGO_SHA256}},
    identity:`${VERSION}:${account.toLowerCase()}:${effective}:${LOGO_SHA256}`};
}
module.exports={prepareSignature,signatureHtml,escapeHtml,VERSION,CID,LOGO_SHA256,LOGO};
