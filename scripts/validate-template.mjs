import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const workflow=JSON.parse(readFileSync(new URL('../n8n/owner-template.json',import.meta.url),'utf8'));
const ops=['folders','folder_counts','profile','search','read','batch_read','thread','attachment','send','reply'];
const trigger=workflow.nodes.find(n=>n.type==='@n8n/n8n-nodes-langchain.mcpTrigger');
assert(trigger);
assert.equal(trigger.parameters.authentication,'n8nOAuth2');
assert.equal(trigger.parameters.requireExecuteAccess,true);
assert.equal(trigger.parameters.path,'rivernet-mail-REPLACE_WITH_GENERATOR');
assert.equal(workflow.active,false);
assert.deepEqual(workflow.pinData,{});
assert.equal(new Set(workflow.nodes.map(n=>n.id)).size,workflow.nodes.length);
const tools=workflow.nodes.filter(n=>n.type==='CUSTOM.rivernetMailTool');
assert.deepEqual(new Set(tools.map(n=>n.parameters.operation)),new Set(ops));
for(const node of tools) {
 assert.equal(node.credentials,undefined);
 assert.deepEqual(workflow.connections[node.name],{ai_tool:[[{node:trigger.name,type:'ai_tool',index:0}]]});
}
for(const node of workflow.nodes) assert.equal(node.credentials,undefined);
console.log('Plantilla válida: diez operaciones, OAuth, ruta por generar, sin credenciales ni pinData');
