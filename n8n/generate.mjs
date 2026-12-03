import {readFileSync,writeFileSync} from 'node:fs';
import {randomBytes,randomUUID} from 'node:crypto';

const source=JSON.parse(readFileSync(new URL('./owner-template.json',import.meta.url),'utf8'));
const trigger=source.nodes.find(n=>n.type==='@n8n/n8n-nodes-langchain.mcpTrigger');
if (!trigger || trigger.parameters.authentication!=='n8nOAuth2' || trigger.parameters.requireExecuteAccess!==true)
  throw new Error('Plantilla MCP inválida');
const suffix=randomBytes(18).toString('hex');
trigger.parameters.path=`rivernet-mail-${suffix}`;
for (const node of source.nodes) node.id=randomUUID();
source.name=`Rivernet Mail MCP - ${suffix}`;
const output=new URL(`./rivernet-mail-${suffix}.json`,import.meta.url);
writeFileSync(output,JSON.stringify(source,null,2)+'\n',{flag:'wx',mode:0o600});
console.log(output.pathname);
