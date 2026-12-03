'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createMailboxService,MailError,parseQuery,searchFilters}=require('../src/mail-core.cjs');
const {createImapAdapter}=require('../src/imap-adapter.cjs');

const alice={host:'imap.example.invalid',port:993,secure:true,user:'alice@example.invalid',password:'synthetic-A'};
const bob={...alice,user:'bob@example.invalid',password:'synthetic-B'};

test('signed cursor binds account, folder, filters and UIDVALIDITY; new UIDs do not shift pages',async()=>{
  let uids=[9,8,7],validity=123;
  const adapter={search:async()=>({uids,uidValidity:validity}),
    summaries:async(_a,_f,ids)=>({uidValidity:validity,items:ids.map(uid=>({uid,subject:`S${uid}`}))})};
  const a=createMailboxService({credential:alice,adapter});
  const b=createMailboxService({credential:bob,adapter});
  const first=await a.execute('search',{folder:'INBOX',from:'x',limit:2});
  assert.deepEqual(first.items.map(x=>x.subject),['S9','S8']);
  assert.equal(first.total,3);assert.equal(first.hasMore,true);
  uids=[10,9,8,7];
  const second=await a.execute('search',{folder:'INBOX',from:'x',limit:2,cursor:first.nextCursor});
  assert.deepEqual(second.items.map(x=>x.subject),['S7']);
  assert.equal(second.total,3);assert.equal(second.hasMore,false);
  await assert.rejects(b.execute('search',{folder:'INBOX',from:'x',cursor:first.nextCursor}),{code:'BAD_CURSOR'});
  await assert.rejects(a.execute('search',{folder:'Sent',from:'x',cursor:first.nextCursor}),{code:'BAD_CURSOR'});
  await assert.rejects(a.execute('search',{folder:'INBOX',from:'y',cursor:first.nextCursor}),{code:'BAD_CURSOR'});
  await assert.rejects(a.execute('search',{folder:'INBOX',from:'x',cursor:first.nextCursor+'x'}),{code:'BAD_CURSOR'});
  validity=124;
  await assert.rejects(a.execute('search',{folder:'INBOX',from:'x',cursor:first.nextCursor}),{code:'BAD_CURSOR'});
  validity=123;uids=[9,7];
  const afterDelete=await a.execute('search',{folder:'INBOX',from:'x',cursor:first.nextCursor});
  assert.equal(afterDelete.total,2);assert(afterDelete.warnings.some(x=>x.includes('changed')));
});

test('query subset is explicit and calendar dates are real',()=>{
  assert.deepEqual(parseQuery('from:alice to:bob subject:"monthly invoice" is:read'),
    {from:'alice',to:'bob',subject:'monthly invoice',unread:false});
  assert.deepEqual(searchFilters({query:'is:starred after:2024-02-29 hello'}),
    {flagged:true,after:'2024-02-29',freeText:'hello'});
  for (const query of ['has:attachment','is:spam','from:a from:b','x y','OR from:a','subject:"unfinished']) {
    assert.throws(()=>parseQuery(query),{code:'BAD_QUERY'});
  }
  for (const date of ['2025-02-29','2024-13-01','2024-01-00','tomorrow']) {
    assert.throws(()=>searchFilters({after:date}),{code:'BAD_DATE'});
  }
  assert.throws(()=>searchFilters({after:'2024-01-03',before:'2024-01-02'}),{code:'BAD_DATE'});
});

test('batch_read preserves order and partial errors; no cross-account ref',async()=>{
  const adapter={search:async()=>({uids:[3,2,1],uidValidity:7}),
    summaries:async(_a,_f,ids)=>({uidValidity:7,items:ids.map(uid=>({uid}))}),
    uidValidity:async()=>7,
    read:async(_a,_f,uid)=>uid===2 ? Promise.reject(new MailError('NOT_FOUND','gone')) :
      ({subject:`S${uid}`,text:'ok',rawBytes:100})};
  const a=createMailboxService({credential:alice,adapter});
  const refs=(await a.execute('search',{limit:3})).items.map(x=>x.ref);
  const b=createMailboxService({credential:bob,adapter});
  const result=await a.execute('batch_read',{refs:[refs[0],refs[1],refs[2]]});
  assert.deepEqual(result.items.map(x=>x.message?.subject || x.error?.code),['S3','NOT_FOUND','S1']);
  assert.equal(result.partial,true);
  const foreign=await b.execute('batch_read',{refs:[refs[0]]});
  assert.equal(foreign.items[0].error.code,'BAD_REFERENCE');
  const huge=createMailboxService({credential:alice,adapter:{...adapter,read:async()=>({text:'x',rawBytes:9*1024*1024})}});
  const capped=await huge.execute('batch_read',{refs});
  assert.equal(capped.truncated,true);
  assert.equal(capped.items.at(-1).error.code,'BATCH_LIMIT');
  await assert.rejects(a.execute('batch_read',{refs:Array(21).fill(refs[0])}),{code:'BAD_BATCH'});
});

test('IMAP search seen:false/true, flagged, STATUS counts and HTML-only read',async()=>{
  let criteria;
  const source=Buffer.from('From: sender@example.invalid\r\nTo: alice@example.invalid\r\nCc: cc@example.invalid\r\nReply-To: answer@example.invalid\r\nMessage-ID: <one@example.invalid>\r\nSubject: HTML\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <b>world</b></p>');
  const message={uid:4,size:source.length,flags:new Set(['\\Flagged']),envelope:{subject:'HTML',from:[{address:'sender@example.invalid'}],date:new Date('2024-01-01')},bodyStructure:{part:'1',type:'text/html'}};
  const imap=createImapAdapter({makeClient:()=>({connect:async()=>{},logout:async()=>{},
    mailboxOpen:async()=>({uidValidity:8}),status:async()=>({messages:42,unseen:3,uidValidity:8}),
    search:async q=>{criteria=q;return [4]},
    fetchOne:async(_uid,q)=>q.headers?{headers:source.subarray(0,source.indexOf('\r\n\r\n')+4)}:message,
    download:async()=>({content:require('node:stream').Readable.from([Buffer.from('<p>Hello <b>world</b></p>')])})})});
  const account={imap:alice};
  await imap.search(account,'INBOX',{unread:false,flagged:true,after:'2024-02-29'});
  assert.equal(criteria.seen,true);assert.equal(criteria.flagged,true);
  await imap.search(account,'INBOX',{unread:true});assert.equal(criteria.seen,false);
  const counts=await imap.folderCounts(account,'INBOX');
  assert.deepEqual({messages:counts.messages,unread:counts.unread},{messages:42,unread:3});
  const read=await imap.read(account,'INBOX',4,8);
  assert.match(read.text,/Hello world/);assert.equal(read.htmlAvailable,true);
  assert.deepEqual(read.cc,['cc@example.invalid']);assert.deepEqual(read.replyTo,['answer@example.invalid']);
  assert.equal(read.flagged,true);assert.equal(read.textTruncated,false);
});

test('thread uses header IDs, never subject-only, and reports limits',async()=>{
  let path='INBOX';
  const headers={
    1:'Message-ID: <root@example.invalid>\r\nSubject: Same\r\n\r\n',
    2:'Message-ID: <child@example.invalid>\r\nReferences: <root@example.invalid>\r\nIn-Reply-To: <root@example.invalid>\r\nSubject: Same\r\n\r\n',
    3:'Message-ID: <unrelated@example.invalid>\r\nSubject: Same\r\n\r\n'};
  const imap=createImapAdapter({makeClient:()=>({connect:async()=>{},logout:async()=>{},
    list:async()=>[{path:'INBOX'},{path:'Sent',specialUse:'\\Sent'}],
    mailboxOpen:async folder=>{path=folder;return {uidValidity:5}},
    search:async()=>path==='INBOX'?[1,2,3]:[],
    fetchOne:async uid=>({uid,headers:Buffer.from(headers[uid]),flags:new Set(),size:100,
      envelope:{subject:'Same',date:new Date(`2024-01-0${uid}`),from:[{address:'sender@example.invalid'}]}})})});
  const account={imap:alice};
  const result=await imap.thread(account,'INBOX',1,5,20);
  assert.equal(result.items.length,2);assert.equal(result.partial,true);assert.equal(result.truncated,false);
  const limited=await imap.thread(account,'INBOX',1,5,1);
  assert.equal(limited.items.length,1);assert.equal(limited.truncated,true);
  await assert.rejects(imap.thread(account,'Archive',1,5,20),{code:'BAD_FOLDER'});
});
