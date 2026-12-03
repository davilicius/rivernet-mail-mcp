'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createHash}=require('node:crypto');
const {createImapAdapter,MAX_ATTACHMENT}=require('../src/imap-adapter.cjs');
const account={imap:{host:'imap.example.invalid',port:993,secure:true,user:'alice@example.invalid',password:'synthetic-secret'}};

function fakeServer({size=2,attachmentSize=2,reportedAttachmentSize=attachmentSize,fail=false}={}) {
  const calls=[];
  const message={uid:41,size,envelope:{subject:'Old mail',from:[{address:'sender@example.invalid'}],date:new Date('2020-01-02')},
    flags:new Set(),bodyStructure:{part:'1',type:'text/plain',childNodes:[{part:'2',type:'text/plain',size:reportedAttachmentSize,disposition:'attachment',dispositionParameters:{filename:'a.txt'}}]}};
  const adapter=createImapAdapter({makeClient:options=>{
    calls.push(['client',{host:options.host,port:options.port,secure:options.secure,logger:options.logger,tls:options.tls}]);
    return {connect:async()=>{if(fail)throw Object.assign(new Error('synthetic-secret'),{code:'ETIMEDOUT'});},
      logout:async()=>calls.push(['logout']),
      mailboxOpen:async(folder,options)=>{calls.push(['open',folder,options]);return {uidValidity:77};},
      list:async()=>[{path:'INBOX',name:'Inbox'},{path:'Archive',name:'Archive'}],
      search:async(criteria,options)=>{calls.push(['search',criteria,options]);return [41];},
      fetchOne:async(uid,query,options)=>{calls.push(['fetch',uid,query,options]);return query.source?
        {source:Buffer.from('From: sender@example.invalid\r\nSubject: Old mail\r\n\r\nHello')} : query.headers?
        {headers:Buffer.from('From: sender@example.invalid\r\nReply-To: reply@example.invalid\r\nSubject: Old mail\r\nMessage-ID: <old@example.invalid>\r\nReferences: <earlier@example.invalid>\r\n\r\n')} : message;},
      download:async(uid,part,options)=>{calls.push(['download',uid,part,options]);return {content:Readable.from([
        (part==='1' ? Buffer.from('Hello') : Buffer.alloc(attachmentSize,65)).subarray(0,options.maxBytes)])};},
    };
  }});
  return {adapter,calls};
}

test('simulated IMAP: folders, criteria, UID read-only, message and attachment',async()=>{
  const {adapter,calls}=fakeServer();
  assert.equal((await adapter.folders(account)).folders.length,2);
  assert.deepEqual((await adapter.search(account,'Archive',{from:'sender',subject:'Old',text:'Hello',after:'2019-01-01',before:'2021-01-01',unread:true})).uids,[41]);
  assert.equal((await adapter.summaries(account,'Archive',[41])).items[0].unread,true);
  assert.equal((await adapter.read(account,'Archive',41,77)).text.trim(),'Hello');
  assert.equal((await adapter.replyMetadata(account,'Archive',41,77)).replyTo,'reply@example.invalid');
  assert.equal((await adapter.attachment(account,'Archive',41,'2',77)).base64,'QUE=');
  assert(calls.filter(x=>x[0]==='open').every(x=>x[2].readOnly===true));
  assert(calls.filter(x=>x[0]==='fetch').every(x=>x[3].uid===true));
  assert.deepEqual(calls.find(x=>x[0]==='search')[1],{from:'sender',subject:'Old',body:'Hello',since:new Date('2019-01-01'),before:new Date('2021-01-01'),seen:false});
  assert(calls.every(x=>!JSON.stringify(x).includes(account.imap.password)));
});

test('size limits, UIDVALIDITY, bad dates and sanitized transport errors',async()=>{
  const big=fakeServer({size:20*1024*1024+1});
  assert.equal((await big.adapter.read(account,'INBOX',41,77)).text,'Hello');
  const large=fakeServer({attachmentSize:MAX_ATTACHMENT+1});
  await assert.rejects(large.adapter.attachment(account,'INBOX',41,'2',77),{code:'TOO_LARGE'});
  const deceptive=fakeServer({attachmentSize:MAX_ATTACHMENT+1,reportedAttachmentSize:1});
  await assert.rejects(deceptive.adapter.attachment(account,'INBOX',41,'2',77),{code:'TOO_LARGE'});
  const server=fakeServer();
  await assert.rejects(server.adapter.read(account,'INBOX',41,78),{code:'BAD_REFERENCE'});
  await assert.rejects(server.adapter.search(account,'INBOX',{after:'bad-date'}),{code:'BAD_DATE'});
  const fail=fakeServer({fail:true});
  await assert.rejects(fail.adapter.folders(account),error=>error.code==='IMAP_ERROR' && !error.message.includes(account.imap.password));
});

test('20 MiB message: selective read and exact decoded chunks of nested PDF',async()=>{
  const bytes=Buffer.alloc(20*1024*1024+29);
  for (let i=0;i<bytes.length;i++) bytes[i]=i%251;
  const calls=[];
  const structure={type:'multipart/mixed',childNodes:[
    {part:'1',type:'text/plain',size:10},
    {part:'2',type:'message/rfc822',childNodes:[{part:'2.1',type:'application/pdf',size:28*1024*1024,
      disposition:'attachment',dispositionParameters:{filename:'nested.pdf'}}]}]};
  const imap=createImapAdapter({makeClient:()=>({connect:async()=>{},logout:async()=>{},
    mailboxOpen:async(_folder,options)=>{assert.equal(options.readOnly,true);return {uidValidity:77}},
    fetchOne:async(_uid,query,options)=>{assert.equal(options.uid,true);calls.push(query);
      if (query.source) throw new Error('whole source must not be fetched');
      if (query.headers) return {headers:Buffer.from('Message-ID: <big@example.invalid>\r\n\r\n')};
      return {uid:41,size:20803851,envelope:{subject:'Large',from:[]},flags:new Set(),bodyStructure:structure};},
    download:async(_uid,part,options)=>{assert.equal(options.uid,true);assert.equal(options.binary,true);
      const data=part==='1'?Buffer.from('Small text'):bytes;
      return {content:Readable.from([data.subarray(0,options.maxBytes)])};}})});
  const read=await imap.read(account,'INBOX',41,77);
  assert.equal(read.text,'Small text');assert.equal(read.messageBytes,20803851);
  assert.equal(read.attachments[0].part,'2.1');assert.equal(read.rawBytes<1024,true);
  await assert.rejects(imap.attachment(account,'INBOX',41,'2.1',77),{code:'TOO_LARGE'});
  const collected=[];let offset=0;let last;
  do {
    last=await imap.attachment(account,'INBOX',41,'2.1',77,{offset,length:128*1024});
    const chunk=Buffer.from(last.base64,'base64');
    assert.equal(createHash('sha256').update(chunk).digest('hex'),last.sha256);
    collected.push(chunk);offset=last.nextOffset;
  } while(last.hasMore);
  assert.deepEqual(Buffer.concat(collected),bytes);assert.equal(last.totalBytes,bytes.length);
  assert.equal(calls.some(query=>query.source),false);
  await assert.rejects(imap.attachment(account,'INBOX',41,'2.2',77,{offset:0,length:100}),{code:'NOT_FOUND'});
  await assert.rejects(imap.attachment(account,'INBOX',41,'2.1',78,{offset:0,length:100}),{code:'BAD_REFERENCE'});
  await assert.rejects(imap.attachment(account,'INBOX',41,'2.1',77,{offset:0,length:128*1024+1}),{code:'BAD_RANGE'});
});

test('BINARY IMAP range fetch uses decoded offsets and never fetches whole MIME part',async()=>{
  const bytes=Buffer.from('0123456789ABCDEFGHIJ');
  let seen;
  const imap=createImapAdapter({makeClient:()=>({capabilities:new Set(['BINARY']),
    connect:async()=>{},logout:async()=>{},mailboxOpen:async()=>({uidValidity:77}),
    fetchOne:async(_uid,query,options)=>{
      if (query.bodyStructure) return {bodyStructure:{type:'multipart/mixed',childNodes:[{part:'2.1',
        type:'application/pdf',disposition:'attachment',size:30,dispositionParameters:{filename:'x.pdf'}}]}};
      seen={query,options};const request=query.bodyParts[0];
      return {bodyParts:new Map([['2.1',bytes.subarray(request.start,request.start+request.maxLength)]]),
        binaryParts:new Set(['2.1'])};},
    download:async()=>{throw new Error('BINARY server must use ranged fetch')}})});
  const first=await imap.attachment(account,'INBOX',41,'2.1',77,{offset:5,length:4});
  assert.equal(Buffer.from(first.base64,'base64').toString(),'5678');
  assert.equal(first.nextOffset,9);assert.equal(first.totalBytes,null);
  assert.deepEqual(seen.query.bodyParts,[{key:'2.1',start:5,maxLength:5}]);
  assert.deepEqual(seen.options,{uid:true,binary:true});
  const last=await imap.attachment(account,'INBOX',41,'2.1',77,{offset:18,length:4});
  assert.equal(last.hasMore,false);assert.equal(last.totalBytes,20);
});

test('Sent APPEND uses discovered folder and exactly the supplied MIME',async()=>{
  const raw=Buffer.from('From: owner@example.invalid\r\n\r\nSynthetic');
  let calls=0;
  const adapter=createImapAdapter({makeClient:()=>({connect:async()=>{},logout:async()=>{},
    list:async()=>[{path:'INBOX'},{path:'Sent Items',specialUse:'\\Sent'}],
    append:async(folder,bytes,flags)=>{calls++;assert.equal(folder,'Sent Items');
      assert.deepEqual(bytes,raw);assert.deepEqual(flags,['\\Seen']);
      return {uid:99,uidValidity:77}}})});
  assert.deepEqual(await adapter.saveSent(account,raw),
    {status:'saved',folder:'Sent Items',uid:99,uidValidity:'77'});
  assert.equal(calls,1);
});
