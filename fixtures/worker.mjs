// Process-boundary fixture using the same public MCP contract as the installed CLI.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import readline from 'node:readline';
import { readFile, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
if (process.env.BRIDGE_COORDINATOR_TOKEN) throw new Error('Worker must not inherit a coordinator credential');
const input = readline.createInterface({ input: process.stdin });
console.log('Enter a coding task');
await new Promise(resolve => input.once('line', resolve));
if (process.argv.includes('--provider-refusal')) {
  console.log('Freebuff free mode refused this request from another program. It was refused and recorded as strike 1 of 5.');
  await new Promise(() => {});
}
const marker = path.join(process.cwd(), '.git', 'worker-attempts');
let attempts = 0;
try { attempts = Number(await readFile(marker, 'utf8')); } catch {}
await writeFile(marker, String(attempts + 1));
let allow = false;
try { await access(path.join(process.cwd(), '.git', 'allow-worker')); allow = true; } catch {}
if ((process.argv.includes('--fail-always') && !allow) || (process.argv.includes('--fail-once') && attempts === 0)) process.exit(1);
const client = new Client({ name: 'worker-fixture', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(process.env.BRIDGE_MCP_URL), { requestInit: { headers: { Authorization: process.env.BRIDGE_WORKER_AUTHORIZATION } } }));
async function call(name, args) {
  const raw = await client.callTool({ name, arguments: args });
  if (raw.isError) throw new Error(raw.content[0].text);
  return JSON.parse(raw.content[0].text);
}
await call('confirm_project', { agent: 'worker', project_path: process.cwd() });
while (true) {
  const task = await call('receive_task', {});
  if (!task) break;
  if (process.argv.includes('--crash-once') && attempts === 0) process.exit(1);
  if (process.argv.includes('--clarify')) {
    await call('request_clarification', { task_id: task.id, message: 'What should I focus on?' });
    await new Promise(resolve => input.once('line', resolve));
    const current = await call('get_task', { task_id: task.id });
    if (current.cancellation_requested) {
      await call('acknowledge_cancellation', { task_id: task.id });
      continue;
    }
  }
  await call('complete_task', { task_id: task.id, result: { summary: 'Fixture review finished', findings: [], checks: ['Read fixture'], unverified: [], reviewed_files: task.review_input.changes.map(change => change.path) } });
}
console.log('Fixture turn finished');
await client.close();
input.close();
