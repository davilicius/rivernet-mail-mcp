'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createMailboxService}=require('../src/mail-core.cjs');
const {createSmtpAdapter}=require('../src/smtp-adapter.cjs');

const imap={host:'imap.example.invalid',port:993,secure:true,user:'owner@example.invalid',password:'synthetic-imap'};
const smtp={host:'smtp.example.invalid',port:465,secure:true,user:'owner@example.invalid',password:'synthetic-smtp'};
const sent=[];
const mailer={send:async (_credential,message)=>{sent.push(message);return {sent:true,messageId:'<new@example.invalid>'};}};
const adapter={search:async()=>({uids:[41],uidValidity:7}),summaries:async()=>({uidValidity:7,items:[{uid:41,subject:'Old'}]}),
  uidValidity:async()=>7,replyMetadata:async()=>({messageId:'<old@example.invalid>',references:'<earlier@example.invalid>',
    replyTo:'sender@example.invalid',from:'other@example.invalid',subject:'Old'})};

test('send and reply are explicit, account fixed and threaded, with no transport until configured',async()=>{
  const noSmtp=createMailboxService({credential:imap,adapter,mailer});
  await assert.rejects(noSmtp.execute('send',{to:['x@example.invalid'],subject:'Hi',text:'Hello'}),{code:'NOT_CONFIGURED'});
  const service=createMailboxService({credential:imap,smtpCredential:smtp,adapter,mailer});
  const found=await service.execute('search',{limit:1});
  assert.equal((await service.execute('send',{to:['friend@example.invalid'],subject:'Hi',text:'Hello'})).sent,true);
  assert.equal(sent[0].from,'owner@example.invalid');
  assert.deepEqual(sent[0].to,['friend@example.invalid']);
  await service.execute('reply',{ref:found.items[0].ref,text:'Reply'});
  assert.equal(sent[1].from,'owner@example.invalid');
  assert.deepEqual(sent[1].to,['sender@example.invalid']);
  assert.equal(sent[1].inReplyTo,'<old@example.invalid>');
  assert.deepEqual(sent[1].references,['<earlier@example.invalid>','<old@example.invalid>']);
  assert.equal(JSON.stringify(sent).includes(smtp.password),false);
});

test('send and reply reject foreign refs, mismatched SMTP and header injection',async()=>{
  const service=createMailboxService({credential:imap,smtpCredential:smtp,adapter,mailer});
  const wrong=createMailboxService({credential:{...imap,user:'other@example.invalid'},smtpCredential:smtp,adapter,mailer});
  const ref=(await service.execute('search',{limit:1})).items[0].ref;
  await assert.rejects(wrong.execute('reply',{ref,text:'Reply'}),{code:'NOT_CONFIGURED'});
  await assert.rejects(service.execute('reply',{ref:'foreign',text:'Reply'}),{code:'BAD_REFERENCE'});
  await assert.rejects(service.execute('send',{to:['friend@example.invalid\r\nBcc:evil@example.invalid'],subject:'Hi',text:'Hello'}),{code:'BAD_ADDRESS'});
  await assert.rejects(service.execute('send',{to:['friend@example.invalid'],subject:'Hi\r\nBcc: evil',text:'Hello'}),{code:'BAD_SUBJECT'});
  const insecure=createMailboxService({credential:imap,smtpCredential:{...smtp,secure:false,disableStartTls:true},adapter,mailer});
  await assert.rejects(insecure.execute('send',{to:['friend@example.invalid'],subject:'Hi',text:'Hello'}),{code:'NOT_CONFIGURED'});
});

test('SMTP adapter uses TLS and sanitizes transport errors without delivery in tests',async()=>{
  let options;
  const adapter=createSmtpAdapter({makeTransport:o=>{options=o;return {sendMail:async()=>({messageId:'<synthetic@example.invalid>'}),close(){}};}});
  assert.deepEqual(await adapter.send(smtp,{from:smtp.user,to:['x@example.invalid'],subject:'Hi',text:'Hello'}),
    {sent:true,messageId:'<synthetic@example.invalid>'});
  assert.equal(options.secure,true);
  assert.equal(options.tls.rejectUnauthorized,true);
  const failing=createSmtpAdapter({makeTransport:()=>({sendMail:async()=>{throw Object.assign(new Error(smtp.password),{code:'EAUTH'});},close(){}})});
  await assert.rejects(failing.send(smtp,{from:smtp.user,to:['x@example.invalid'],subject:'Hi',text:'Hello'}),
    error=>error.code==='SMTP_ERROR' && !error.message.includes(smtp.password));
  const rejected=createSmtpAdapter({makeTransport:()=>({sendMail:async()=>{throw Object.assign(new Error('recipient refused'),
    {code:'EENVELOPE',responseCode:550,command:'RCPT TO'});},close(){}})});
  await assert.rejects(rejected.send(smtp,{from:smtp.user,to:['x@example.invalid'],subject:'Hi',text:'Hello'}),
    {code:'SMTP_REJECTED'});
});
