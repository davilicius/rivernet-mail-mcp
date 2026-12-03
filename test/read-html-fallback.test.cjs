'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createImapAdapter}=require('../src/imap-adapter.cjs');

const account={imap:{host:'imap.example.invalid',port:993,secure:true,
  user:'reader@example.invalid',password:'synthetic-secret'}};
const headers=Buffer.from('From: sender@example.invalid\r\nMessage-ID: <test@example.invalid>\r\n\r\n');

function fixture({plain,html,structure,size=8*1024}={}) {
  const calls=[];
  const parts=new Map([['1.1',plain],['1.2',html],['2.1',plain],['2.2',html]]);
  const adapter=createImapAdapter({makeClient:()=>({
    connect:async()=>{},logout:async()=>{},
    mailboxOpen:async(_folder,options)=>{assert.equal(options.readOnly,true);return {uidValidity:77}},
    fetchOne:async(_uid,query,options)=>{
      assert.deepEqual(options,{uid:true});
      assert.equal(query.source,undefined,'must not fetch the complete MIME source');
      if (query.headers) return {headers};
      return {uid:41,size,flags:new Set(),envelope:{subject:'Test'},bodyStructure:structure};
    },
    download:async(_uid,part,options)=>{
      assert.equal(options.uid,true);assert.equal(options.binary,true);
      calls.push(part);
      const data=parts.get(part);
      assert(data !== undefined,`unexpected MIME part ${part}`);
      return {content:Readable.from([Buffer.from(data).subarray(0,options.maxBytes)])};
    },
  })});
  return {adapter,calls};
}

test('empty plain part falls back to nested HTML without fetching attachments or whole source',async()=>{
  const structure={type:'multipart/mixed',childNodes:[
    {type:'multipart/alternative',childNodes:[
      {part:'1.1',type:'text/plain'},
      {part:'1.2',type:'text/html'}]},
    {part:'2',type:'application/pdf',disposition:'attachment',
      dispositionParameters:{filename:'unread.pdf'},size:20*1024*1024}]};
  const {adapter,calls}=fixture({plain:'',html:'<p>Payment <b>notice</b></p>',structure,
    size:21*1024*1024});
  const result=await adapter.read(account,'INBOX',41,77);
  assert.match(result.text,/Payment notice/);
  assert.equal(result.bodyPart,'1.2');assert.equal(result.htmlAvailable,true);
  assert.equal(result.messageBytes,21*1024*1024);
  assert.equal(result.rawBytes,headers.length+Buffer.byteLength('<p>Payment <b>notice</b></p>'));
  assert.equal(result.bodyPartial,false);assert.equal(result.textTruncated,false);
  assert.deepEqual(calls,['1.1','1.2']);
  assert.equal(result.attachments[0].filename,'unread.pdf');
});

test('whitespace-only plain part uses HTML; useful plain part avoids extra download',async()=>{
  const structure={type:'multipart/alternative',childNodes:[
    {part:'1.1',type:'text/plain'},{part:'1.2',type:'text/html'}]};
  const blank=fixture({plain:' \r\n\t',html:'<div>HTML fallback</div>',structure});
  const fallback=await blank.adapter.read(account,'INBOX',41,77);
  assert.match(fallback.text,/HTML fallback/);
  assert.deepEqual(blank.calls,['1.1','1.2']);
  assert.equal(fallback.rawBytes,headers.length+Buffer.byteLength(' \r\n\t')+
    Buffer.byteLength('<div>HTML fallback</div>'));
  const valid=fixture({plain:'Plain answer',html:'<p>Different HTML</p>',structure});
  const result=await valid.adapter.read(account,'INBOX',41,77);
  assert.equal(result.text,'Plain answer');assert.equal(result.bodyPart,'1.1');
  assert.deepEqual(valid.calls,['1.1']);
});

test('HTML-only message remains readable with one bounded MIME part',async()=>{
  const structure={part:'1.2',type:'text/html'};
  const {adapter,calls}=fixture({html:'<p>Only <strong>HTML</strong></p>',structure});
  const result=await adapter.read(account,'INBOX',41,77);
  assert.match(result.text,/Only HTML/);
  assert.equal(result.bodyPart,'1.2');assert.deepEqual(calls,['1.2']);
});
