'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createMailboxService}=require('../src/mail-core.cjs');

const alice={host:'imap.example.invalid',port:993,secure:true,user:'alice@example.invalid',password:'synthetic-A'};
const bob={...alice,user:'bob@example.invalid',password:'synthetic-B'};
const events=[];
const adapter={
  folders:async a => ({folders:[{path:'INBOX'}],user:a.imap.user}),
  search:async (a,folder) => {events.push([a.imap.user,folder]);return {uids:[10,11],uidValidity:123};},
  summaries:async (_a,_f,uids) => ({uidValidity:123,items:uids.map(uid=>({uid,subject:`Message ${uid}`}))}),
  uidValidity:async()=>123,
  read:async(_a,_f,uid)=>({subject:`Message ${uid}`,text:'synthetic body'}),
  attachment:async(_a,_f,uid,part)=>({filename:'a.txt',part,uid,base64:'YQ=='}),
};

test('fixed credential, historical page, and opaque account-bound reference',async()=>{
  const a=createMailboxService({credential:alice,adapter});
  const b=createMailboxService({credential:bob,adapter});
  const result=await a.execute('search',{folder:'Archive',limit:1,offset:0,mailbox:'bob'});
  assert.deepEqual(events.at(-1),['alice@example.invalid','Archive']);
  assert.equal(result.total,2);assert.equal(result.nextOffset,1);
  assert.equal(result.items[0].uid,undefined);
  const ref=result.items[0].ref;
  assert.deepEqual(await a.execute('read',{folder:'Archive',ref}),{subject:'Message 11',text:'synthetic body'});
  assert.deepEqual(await a.execute('attachment',{folder:'Archive',ref,part:'2.1'}),
    {filename:'a.txt',part:'2.1',uid:11,base64:'YQ=='});
  await assert.rejects(b.execute('read',{folder:'Archive',ref}),{code:'BAD_REFERENCE'});
  await assert.rejects(a.execute('read',{folder:'INBOX',ref}),{code:'BAD_REFERENCE'});
  const changed=createMailboxService({credential:alice,adapter:{...adapter,uidValidity:async()=>124}});
  await assert.rejects(changed.execute('read',{folder:'Archive',ref}),{code:'BAD_REFERENCE'});
  assert.equal(JSON.stringify(result).includes(alice.password),false);
  assert.equal(JSON.stringify(result).includes(alice.user),false);
});

test('bounds, no send/delete, failures distinct from zero results',async()=>{
  const service=createMailboxService({credential:alice,adapter});
  await assert.rejects(service.execute('search',{limit:101}),{code:'BAD_PAGE'});
  await assert.rejects(service.execute('search',{offset:-1}),{code:'BAD_PAGE'});
  await assert.rejects(service.execute('search',{folder:'\0'}),{code:'BAD_FOLDER'});
  await assert.rejects(service.execute('send',{}),{code:'NOT_CONFIGURED'});
  await assert.rejects(service.execute('delete',{}),{code:'BAD_OPERATION'});
  const failed=createMailboxService({credential:alice,adapter:{...adapter,search:async()=>{throw new Error('synthetic timeout');}}});
  await assert.rejects(failed.execute('search',{}),/synthetic timeout/);
  assert.throws(()=>createMailboxService({credential:{...alice,secure:false},adapter}),{code:'NOT_CONFIGURED'});
});
