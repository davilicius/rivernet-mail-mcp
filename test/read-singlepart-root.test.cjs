'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createImapAdapter}=require('../src/imap-adapter.cjs');

const account={imap:{host:'imap.example.invalid',user:'reader@example.invalid',password:'synthetic'}};
const headers=Buffer.from('Message-ID: <single@example.invalid>\r\n\r\n');

function fixture(structure,decoded) {
  const calls=[];
  const adapter=createImapAdapter({makeClient:()=>({
    connect:async()=>{},logout:async()=>{},
    mailboxOpen:async(_folder,options)=>{assert.equal(options.readOnly,true);return {uidValidity:77}},
    fetchOne:async(_uid,query,options)=>{
      assert.deepEqual(options,{uid:true});
      assert.equal(query.source,undefined);
      if (query.headers) return {headers};
      return {uid:41,size:3002,flags:new Set(),envelope:{subject:'Single part'},bodyStructure:structure};
    },
    download:async(_uid,part,options)=>{
      calls.push([part,options]);
      return {content:Readable.from([Buffer.from(decoded).subarray(0,options.maxBytes)])};
    },
  })});
  return {adapter,calls};
}

test('single-part root plain is read through IMAP part 1 without marking Seen',async()=>{
  const {adapter,calls}=fixture({type:'text/plain',parameters:{charset:'utf-8'},encoding:'quoted-printable'},'Plain body');
  const result=await adapter.read(account,'INBOX',41,77);
  assert.equal(result.text,'Plain body');
  assert.equal(result.bodyPart,'1');
  assert.equal(result.htmlAvailable,false);
  assert.equal(result.rawBytes,headers.length+10);
  assert.deepEqual(calls,[['1',{uid:true,maxBytes:512*1024+1,binary:true}]]);
});

test('single-part root HTML converts decoded HTML to text',async()=>{
  const {adapter,calls}=fixture({type:'text/html',parameters:{charset:'iso-8859-1'},encoding:'base64'},'<p>Crédito <b>válido</b></p>');
  const result=await adapter.read(account,'INBOX',41,77);
  assert.match(result.text,/Crédito válido/);
  assert.equal(result.bodyPart,'1');
  assert.equal(result.htmlAvailable,true);
  assert.equal(calls[0][0],'1');
});

test('legitimately empty single-part root remains empty but records the selected part',async()=>{
  const {adapter,calls}=fixture({type:'text/plain'},'');
  const result=await adapter.read(account,'INBOX',41,77);
  assert.equal(result.text,'');
  assert.equal(result.bodyPart,'1');
  assert.equal(result.rawBytes,headers.length);
  assert.equal(calls.length,1);
});

test('single-part root keeps the 512 KiB download cap and reports truncation',async()=>{
  const {adapter,calls}=fixture({type:'text/plain'},'x'.repeat(512*1024+100));
  const result=await adapter.read(account,'INBOX',41,77);
  assert.equal(result.bodyPart,'1');
  assert.equal(result.bodyPartial,true);
  assert.equal(result.textTruncated,true);
  assert.equal(result.text.length,100000);
  assert.equal(result.rawBytes,headers.length+512*1024+1);
  assert.equal(calls.length,1);
});

test('single-part text attachment is never selected as the message body',async()=>{
  const {adapter,calls}=fixture({type:'text/plain',disposition:'attachment'},'secret attachment');
  const result=await adapter.read(account,'INBOX',41,77);
  assert.equal(result.text,'');
  assert.equal(result.bodyPart,null);
  assert.equal(calls.length,0);
});
