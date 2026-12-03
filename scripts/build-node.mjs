import {mkdir,copyFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve,dirname} from 'node:path';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const dist=resolve(root,'n8n-node/dist');
await mkdir(resolve(dist,'nodes'),{recursive:true});
await mkdir(resolve(dist,'lib'),{recursive:true});
await copyFile(resolve(root,'n8n-node/nodes/RivernetMailTool.node.js'),resolve(dist,'nodes/RivernetMailTool.node.js'));
for (const name of ['mail-core.cjs','imap-adapter.cjs','smtp-adapter.cjs','outbound.cjs']) {
  await copyFile(resolve(root,'src',name),resolve(dist,'lib',name));
}
await copyFile(resolve(root,'src/signature.cjs'),resolve(dist,'lib/signature.cjs'));
await mkdir(resolve(dist,'lib/assets'),{recursive:true});
await copyFile(resolve(root,'src/assets/rivernet-symbol.png'),resolve(dist,'lib/assets/rivernet-symbol.png'));
