'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {prepareSignature}=require('../src/signature.cjs');

test('generic signature uses only the selected account and never sends by default',()=>{
 const input={account:'owner@example.invalid',operation:'send',body:'Texto <sintético>'};
 const automatic=prepareSignature(input);
 assert.equal(automatic.metadata.mode,'none');
 assert.equal(automatic.inlineAttachment,null);
 const full=prepareSignature({...input,mode:'full'});
 assert.match(full.text,/owner@example\.invalid/);
 assert.match(full.html,/cid:rivernet-symbol-v1@rivernet\.com\.mx/);
 assert.match(full.html,/&lt;sintético&gt;/);
 assert.equal(full.inlineAttachment.contentType,'image/png');
 assert.equal(prepareSignature({...input,body:full.text,mode:'compact'}).text.split('owner@example.invalid').length,2);
});
