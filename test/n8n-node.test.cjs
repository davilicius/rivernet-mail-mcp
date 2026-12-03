'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {RivernetMailTool}=require('../n8n-node/dist/nodes/RivernetMailTool.node.js');

test('native credential and AI-tool contract; no account selector or outbound bridge',async()=>{
  const node=new RivernetMailTool();
  assert.deepEqual(node.description.outputs,['ai_tool']);
  assert.deepEqual(node.description.credentials,[{name:'imap',required:true},
    {name:'smtp',required:false,displayOptions:{show:{operation:['send','reply']}}}]);
  let selected;
  const ctx={getNodeParameter:(name)=>name==='operation'?'folders':undefined,
    getCredentials:async type=>{if(type==='smtp')throw new Error('not selected');selected=type;
      return {host:'imap.example.invalid',port:993,secure:true,user:'a@example.invalid',password:'synthetic'};}};
  const {response}=await node.supplyData.call(ctx,0);
  assert.equal(selected,'imap');
  assert.equal(response.name,'rivernet_mail_folders');
  assert.equal('mailbox' in response.schema.shape,false);
  assert.equal(JSON.stringify(node.description).includes('8765'),false);
  assert.equal(JSON.stringify(node.description).includes('synthetic'),false);
  for (const operation of ['folders','folder_counts','profile','search','read','batch_read','thread','attachment','send','reply']) {
    const context={...ctx,getNodeParameter:()=>operation};
    const item=await node.supplyData.call(context,0);
    assert.equal(item.response.name,`rivernet_mail_${operation}`);
    assert.equal('mailbox' in item.response.schema.shape,false);
    assert.equal('account_id' in item.response.schema.shape,false);
    if (operation==='send' || operation==='reply') {
      await assert.rejects(item.response.invoke(operation==='send' ?
        {to:['recipient@example.invalid'],subject:'Test',text:'Hello'} : {ref:'invalid',text:'Hello'}),
      /NOT_CONFIGURED|SMTP|Select a personal SMTP/);
    }
  }
  const search=(await node.supplyData.call({...ctx,getNodeParameter:()=> 'search'},0)).response;
  assert.deepEqual(Object.keys(search.schema.shape),
    ['folder','from','subject','to','cc','text','query','after','before','unread','flagged','limit','offset','cursor']);
  assert.equal(search.description.includes('nextCursor'),true);
  const batch=(await node.supplyData.call({...ctx,getNodeParameter:()=> 'batch_read'},0)).response;
  assert.equal(batch.schema.safeParse({refs:['opaque']}).success,true);
  assert.equal(batch.schema.safeParse({refs:[]}).success,false);
  for (const operation of ['send','reply']) {
    const tool=(await node.supplyData.call({...ctx,getNodeParameter:()=>operation},0)).response;
    const base=operation==='send' ? {to:['recipient@example.invalid'],subject:'Test',text:'Hello'} :
      {ref:'opaque',text:'Hello'};
    const extended={...base,cc:['copy@example.invalid'],attachments:[{folder:'INBOX',ref:'opaque',part:'2.1'}],
      idempotencyKey:'unique-key-123',dryRun:true,saveSent:false};
    assert.equal(tool.schema.safeParse(extended).success,true);
    assert.equal(tool.schema.safeParse({...extended,signatureMode:'compact'}).success,true);
    assert.equal(tool.schema.safeParse({...extended,signatureMode:'invented'}).success,false);
    assert.equal(tool.schema.safeParse({...extended,html:'<b>Injected</b>'}).success,false);
    assert.equal(tool.schema.safeParse({...extended,attachments:[{filename:'file.pdf',
      contentType:'application/pdf',contentBase64:'AQID'}]}).success,true);
    assert.equal(tool.schema.safeParse({...extended,attachments:[{filename:'file.pdf',
      contentType:'application/pdf',contentBase64:'AQID',ref:'opaque',part:'1'}]}).success,false);
    assert.equal(tool.schema.safeParse({...extended,attachments:[{ref:'opaque',part:'2',path:'/tmp/file'}]}).success,false);
    assert.equal(tool.schema.safeParse({...extended,extra:'ignored?'}).success,false);
    assert.equal(tool.schema.safeParse({...extended,idempotencyKey:'short'}).success,false);
    assert.equal(tool.schema.safeParse({...extended,cc:Array(11).fill('copy@example.invalid')}).success,false);
  }
});
