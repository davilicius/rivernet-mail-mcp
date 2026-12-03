'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {simpleParser}=require('mailparser');
const nodemailer=require('nodemailer');
const {createMailboxService}=require('../src/mail-core.cjs');
const {createIdempotencyStore,compose}=require('../src/outbound.cjs');

const imap={host:'imap.example.invalid',port:993,secure:true,user:'owner@example.invalid',password:'synthetic-imap'};
const smtp={host:'smtp.example.invalid',port:465,secure:true,user:'owner@example.invalid',password:'synthetic-smtp'};
const baseAdapter={search:async()=>({uids:[41,42],uidValidity:77}),
  summaries:async(_account,_folder,uids)=>({uidValidity:77,items:uids.map(uid=>({uid,subject:'Synthetic'}))}),
  uidValidity:async()=>77,
  replyMetadata:async()=>({messageId:'<source@example.invalid>',references:['<prior@example.invalid>'],
    replyTo:'source@example.invalid',from:'other@example.invalid',subject:'Old topic'}),
  saveSent:async()=>({status:'saved',folder:'Sent',uid:51,uidValidity:'5'})};

test('Nodemailer raw SMTP handoff preserves the exact MIME bytes and envelope',async()=>{
  const message={from:smtp.user,to:['primary@example.invalid'],cc:['copy@example.invalid'],
    subject:'Synthetic',text:'Body',attachments:[{filename:'a.pdf',content:Buffer.from('PDF'),contentType:'application/pdf'}]};
  const built=await compose(message);
  const transport=nodemailer.createTransport({streamTransport:true,buffer:true});
  const result=await transport.sendMail({...message,raw:built.raw,
    envelope:{from:smtp.user,to:[...message.to,...message.cc]}});
  assert.deepEqual(result.message,built.raw);
  assert.deepEqual(result.envelope.to,['primary@example.invalid','copy@example.invalid']);
  transport.close();
});

test('dryRun and reply: six source PDFs, CC dedupe, exact MIME, Sent copy from same raw',async()=>{
  const files=[Buffer.alloc(9*1024*1024,65),...Array.from({length:5},(_,i)=>Buffer.alloc(1250000,i+66))];
  let sendCalls=0,appendCalls=0,rawSent,rawAppended;
  const adapter={...baseAdapter,
    attachmentBytes:async(_account,folder,uid,part,validity,maxBytes)=>{
      assert.equal(folder,'INBOX');assert.equal(uid,41);assert.equal(validity,77);
      const bytes=files[Number(part)-1];assert(bytes.length<=maxBytes);
      return {filename:`document-${part}.pdf`,type:'application/pdf',bytes};},
    saveSent:async(_account,raw)=>{appendCalls++;rawAppended=raw;return baseAdapter.saveSent()}};
  const mailer={send:async(_smtp,message)=>{sendCalls++;rawSent=message.raw;
    assert.deepEqual(message.envelope.to,['source@example.invalid','copy@example.invalid']);
    return {sent:true,messageId:'<out@example.invalid>'}}};
  const service=createMailboxService({credential:imap,smtpCredential:smtp,adapter,mailer});
  const refs=(await service.execute('search',{limit:2})).items;
  const origin=refs[1].ref;
  const replyRef=refs[0].ref;
  const attachments=files.map((_,i)=>({folder:'INBOX',ref:origin,part:String(i+1)}));
  const payload={ref:replyRef,text:'Respuesta de prueba',subject:'Nuevo asunto',
    cc:['copy@example.invalid','COPY@example.invalid','source@example.invalid'],attachments};
  const preview=await service.execute('reply',{...payload,dryRun:true});
  assert.equal(preview.dryRun,true);assert.equal(preview.accepted,false);
  assert.equal(sendCalls,0);assert.equal(appendCalls,0);
  assert.equal(preview.attachments.length,6);assert(preview.mimeBytes>15*1024*1024);
  assert(preview.mimeBytes<36*1024*1024);
  const result=await service.execute('reply',payload);
  assert.equal(result.accepted,true);assert.equal(result.sentCopy.status,'saved');
  assert.equal(sendCalls,1);assert.equal(appendCalls,1);assert.deepEqual(rawSent,rawAppended);
  const parsed=await simpleParser(rawSent);
  assert.equal(parsed.subject,'Nuevo asunto');assert.equal(parsed.inReplyTo,'<source@example.invalid>');
  assert.deepEqual(parsed.cc.value.map(value=>value.address),['copy@example.invalid']);
  assert.equal(parsed.attachments.length,6);
  for (let i=0;i<6;i++) {
    assert.equal(parsed.attachments[i].filename,`document-${i+1}.pdf`);
    assert.deepEqual(parsed.attachments[i].content,files[i]);
  }
});

test('source refs are account/folder bound; limits and unknown keys are rejected',async()=>{
  const adapter={...baseAdapter,attachmentBytes:async()=>({filename:'x.pdf',type:'application/pdf',bytes:Buffer.alloc(20*1024*1024+1)})};
  const service=createMailboxService({credential:imap,smtpCredential:smtp,adapter,mailer:{send:async()=>{throw Error('unexpected SMTP')}}});
  const ref=(await service.execute('search',{limit:1})).items[0].ref;
  const foreign=createMailboxService({credential:{...imap,user:'other@example.invalid'},smtpCredential:{...smtp,user:'other@example.invalid'},adapter,mailer:{send:async()=>{}}});
  await assert.rejects(foreign.execute('send',{to:['a@example.invalid'],subject:'Hi',text:'Body',
    attachments:[{ref,part:'1'}],dryRun:true}),{code:'BAD_REFERENCE'});
  await assert.rejects(service.execute('send',{to:['a@example.invalid'],subject:'Hi',text:'Body',
    attachments:[{ref,folder:'Archive',part:'1'}],dryRun:true}),{code:'BAD_REFERENCE'});
  await assert.rejects(service.execute('send',{to:['a@example.invalid'],subject:'Hi',text:'Body',
    attachments:[{ref,part:'1'}],dryRun:true}),{code:'MIME_LIMIT'});
  await assert.rejects(service.execute('send',{to:['a@example.invalid'],subject:'Hi',text:'Body',
    attachments:Array(11).fill({ref,part:'1'}),dryRun:true}),{code:'BAD_ATTACHMENT'});
  const cumulative=createMailboxService({credential:imap,smtpCredential:smtp,
    adapter:{...baseAdapter,attachmentBytes:async()=>({filename:'x.pdf',type:'application/pdf',
      bytes:Buffer.alloc(13*1024*1024)})},mailer:{send:async()=>{throw Error('unexpected SMTP')}}});
  await assert.rejects(cumulative.execute('send',{to:['a@example.invalid'],subject:'Hi',text:'Body',
    attachments:[{ref,part:'1'},{ref,part:'2'}],dryRun:true}),{code:'MIME_LIMIT'});
});

test('durable idempotency: replay, content conflict, concurrency, ambiguous SMTP and failed APPEND',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rivernet-idem-'));
  try {
    const store=createIdempotencyStore({directory});let sends=0;
    const mailer={send:async()=>{sends++;await new Promise(resolve=>setTimeout(resolve,20));return {sent:true,messageId:'<sent@example.invalid>'}}};
    const service=createMailboxService({credential:imap,smtpCredential:smtp,adapter:baseAdapter,mailer,idempotencyStore:store});
    const payload={to:['x@example.invalid'],cc:['c@example.invalid'],subject:'Hello',text:'Body',
      idempotencyKey:'same-key-123'};
    const [first,concurrent]=await Promise.all([service.execute('send',payload),service.execute('send',payload)]);
    assert.equal(sends,1);assert.equal(first.accepted || concurrent.accepted,true);
    assert.equal(first.delivery==='unknown' || concurrent.delivery==='unknown',true);
    const replay=await service.execute('send',payload);
    assert.equal(replay.accepted,true);assert.equal(replay.replayed,true);assert.equal(sends,1);
    await assert.rejects(service.execute('send',{...payload,text:'Changed'}),{code:'IDEMPOTENCY_CONFLICT'});
    const failing=createMailboxService({credential:imap,smtpCredential:smtp,adapter:baseAdapter,
      mailer:{send:async()=>{sends++;throw Error('ambiguous network failure')}},idempotencyStore:store});
    const failed={...payload,idempotencyKey:'ambiguous-123'};
    assert.equal((await failing.execute('send',failed)).delivery,'unknown');
    assert.equal((await failing.execute('send',failed)).delivery,'unknown');
    assert.equal(sends,2);
    const rejected=createMailboxService({credential:imap,smtpCredential:smtp,adapter:baseAdapter,
      mailer:{send:async()=>{sends++;throw Object.assign(Error('no delivery'),{code:'SMTP_REJECTED'})}},idempotencyStore:store});
    const refused={...payload,idempotencyKey:'refused-key-123'};
    assert.equal((await rejected.execute('send',refused)).rejected,true);
    assert.equal((await rejected.execute('send',refused)).replayed,true);
    assert.equal(sends,3);
    const appendFail=createMailboxService({credential:imap,smtpCredential:smtp,
      adapter:{...baseAdapter,saveSent:async()=>{throw Error('APPEND failed')}},mailer,idempotencyStore:store});
    const appended={...payload,idempotencyKey:'append-fail-123'};
    const once=await appendFail.execute('send',appended);
    assert.equal(once.accepted,true);assert.equal(once.sentCopy.status,'failed');
    assert.equal((await appendFail.execute('send',appended)).replayed,true);
    assert.equal(sends,4);
  } finally { await fs.rm(directory,{recursive:true,force:true}); }
});

test('inline and IMAP attachments mix in send and reply with exact MIME bytes and safe dryRun',async()=>{
  const inline=Buffer.from([0,1,2,127,128,255,13,10]);
  const source=Buffer.from('synthetic IMAP part');
  let sends=0,appends=0;
  const raws=[];
  const adapter={...baseAdapter,attachmentBytes:async()=>({filename:'from-imap.txt',type:'text/plain',bytes:source}),
    saveSent:async()=>{appends++;return {status:'saved',folder:'Sent'}}};
  const mailer={send:async(_smtp,message)=>{sends++;raws.push(message.raw);return {sent:true,messageId:'<synthetic@example.invalid>'}}};
  const service=createMailboxService({credential:imap,smtpCredential:smtp,adapter,mailer});
  const ref=(await service.execute('search',{limit:1})).items[0].ref;
  const attachments=[{filename:'chat.pdf',contentType:'application/pdf',contentBase64:inline.toString('base64'),
    sha256:require('node:crypto').createHash('sha256').update(inline).digest('hex')},{ref,part:'1'}];
  for (const operation of ['send','reply']) {
    const input=operation==='send' ? {to:['x@example.invalid'],subject:'Synthetic',text:'Body',attachments} :
      {ref,text:'Body',attachments};
    const preview=await service.execute(operation,{...input,dryRun:true,idempotencyKey:'preview-123'});
    assert.equal(preview.dryRun,true);assert.equal(sends,operation==='send'?0:1);
    assert.equal(appends,operation==='send'?0:1);
    assert.equal(preview.attachments[0].filename,'chat.pdf');
    assert.equal(preview.attachments[0].size,inline.length);
    assert.equal(JSON.stringify(preview).includes(attachments[0].contentBase64),false);
    await service.execute(operation,input);
    const parsed=await simpleParser(raws.at(-1));
    assert.deepEqual(parsed.attachments.map(a=>a.content),[inline,source]);
  }
  assert.equal(sends,2);assert.equal(appends,2);
});

test('inline validation, predecode limits, and byte-sensitive idempotency',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rivernet-inline-idem-'));
  try {
    let sends=0,appends=0;
    const service=createMailboxService({credential:imap,smtpCredential:smtp,
      adapter:{...baseAdapter,saveSent:async()=>{appends++;return {status:'saved'}}},
      mailer:{send:async()=>{sends++;return {sent:true}}},
      idempotencyStore:createIdempotencyStore({directory})});
    const base={to:['x@example.invalid'],subject:'Synthetic',text:'Body',idempotencyKey:'inline-key-123'};
    const replyRef=(await service.execute('search',{limit:1})).items[0].ref;
    const replyBase={ref:replyRef,text:'Body'};
    const item={filename:'file.bin',contentType:'application/octet-stream',contentBase64:'AQID'};
    for (const invalid of [
      {...item,ref:'opaque',part:'1'}, {...item,path:'/tmp/file'}, {...item,url:'https://example.invalid/x'},
      {...item,filename:'../file'}, {...item,filename:'https:evil'}, {...item,filename:'bad\r\nname'},
      {...item,contentType:'application/pdf\r\nX: injected'}, {...item,contentBase64:'AQI'},
      {...item,contentBase64:'AQI='+'A'}, {...item,contentBase64:'AR=='},
      {...item,sha256:'0'.repeat(64)}, {...item,contentBase64:'A'.repeat(4*Math.ceil((20*1024*1024+1)/3))},
    ]) {
      await assert.rejects(service.execute('send',{...base,attachments:[invalid],dryRun:true}),
        error=>['BAD_ATTACHMENT','MIME_LIMIT'].includes(error.code));
      await assert.rejects(service.execute('reply',{...replyBase,attachments:[invalid],dryRun:true}),
        error=>['BAD_ATTACHMENT','MIME_LIMIT'].includes(error.code));
    }
    const huge={...item,contentBase64:Buffer.alloc(13*1024*1024).toString('base64')};
    await assert.rejects(service.execute('send',{...base,attachments:[huge,huge],dryRun:true}),{code:'MIME_LIMIT'});
    await assert.rejects(service.execute('reply',{...replyBase,attachments:[huge,huge],dryRun:true}),{code:'MIME_LIMIT'});
    assert.equal(sends,0);assert.equal(appends,0);
    const first=await service.execute('send',{...base,attachments:[item]});
    assert.equal(first.accepted,true);
    assert.equal((await service.execute('send',{...base,attachments:[item]})).replayed,true);
    await assert.rejects(service.execute('send',{...base,attachments:[{...item,contentBase64:'AQIE'}]}),
      {code:'IDEMPOTENCY_CONFLICT'});
    assert.equal(sends,1);
  } finally { await fs.rm(directory,{recursive:true,force:true}); }
});
