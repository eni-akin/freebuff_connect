import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

test('Codex can discover the launcher and receive an unsupported-operation response without starting a bridge', async t => {
  const state = await mkdtemp(path.join(tmpdir(), 'freebuff-stdio-'));
  const client = new Client({ name: 'codex-launcher-test', version: '1.0.0' });
  t.after(async () => { await client.close(); await rm(state, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve('src/launcher-mcp.js')], env: { ...process.env, FREEBUFF_CONNECT_STATE: state }, stderr: 'pipe' }));
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'freebuff_connect'));
  const raw = await client.callTool({ name: 'freebuff_connect', arguments: { operation: 'fix', project: '/unapproved-project' } });
  assert.equal(raw.isError, true);
  assert.equal(JSON.parse(raw.content[0].text).code, 'UNSUPPORTED_OPERATION');
});
