import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startBridge } from '../src/server.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'freebuff-bridge-'));
  const project = await realpath(dir);
  const db = path.join(dir, 'tasks.sqlite');
  let bridge;
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    if (bridge) await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function start() {
    bridge = await startBridge({ project, db, port: 0 });
    return bridge;
  }
  async function stop() {
    await bridge.close();
    bridge = undefined;
  }
  async function connect() {
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url)));
    clients.push(client);
    return client;
  }
  return { project, start, stop, connect };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

async function error(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.content[0].text;
}

test('two assignments complete in order with correlated results across restart', async (t) => {
  const f = await fixture(t);
  await f.start();
  let coordinator = await f.connect();
  let worker = await f.connect();
  assert.deepEqual(await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project }), { project_path: f.project, confirmed: true });
  assert.deepEqual(await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project }), { project_path: f.project, confirmed: true });

  const one = await call(coordinator, 'submit_task', { request_id: 'review-1', title: 'First review', instructions: 'Review alpha' });
  const two = await call(coordinator, 'submit_task', { request_id: 'review-2', title: 'Second review', instructions: 'Review beta' });
  assert.notEqual(one.id, two.id);
  assert.equal((await call(coordinator, 'submit_task', { request_id: 'review-1', title: 'First review', instructions: 'Review alpha' })).id, one.id);

  await f.stop();
  await f.start();
  coordinator = await f.connect();
  worker = await f.connect();
  assert.equal((await call(coordinator, 'get_task', { task_id: one.id })).status, 'queued');
  assert.equal((await call(worker, 'receive_task', {})).id, one.id);
  assert.equal(await call(worker, 'receive_task', {}), null);
  await call(worker, 'complete_task', { task_id: one.id, result: { summary: 'Alpha checked', findings: [], checks: ['Read diff'], unverified: [] } });
  assert.equal((await call(worker, 'receive_task', {})).id, two.id);
  await call(worker, 'complete_task', { task_id: two.id, result: { summary: 'Beta checked', findings: [], checks: [], unverified: ['Tests'] } });
  assert.equal((await call(coordinator, 'get_task', { task_id: one.id })).result.summary, 'Alpha checked');
  assert.equal((await call(coordinator, 'get_task', { task_id: two.id })).result.summary, 'Beta checked');
});

test('competing receives claim only one task and retry conflicts are rejected', async (t) => {
  const f = await fixture(t);
  await f.start();
  const coordinator = await f.connect();
  const firstWorker = await f.connect();
  const secondWorker = await f.connect();
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(firstWorker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const task = await call(coordinator, 'submit_task', { request_id: 'same', title: 'Review', instructions: 'Read diff' });
  const received = await Promise.all([call(firstWorker, 'receive_task', {}), call(secondWorker, 'receive_task', {})]);
  assert.deepEqual(received.map(value => value?.id ?? null).sort(), [null, task.id].sort());
  assert.match(await error(coordinator, 'submit_task', { request_id: 'same', title: 'Different', instructions: 'Read diff' }), /already used/);
  assert.equal((await call(coordinator, 'get_task', { task_id: task.id })).status, 'active');
});

test('restart interrupts claimed work until explicit resumption', async (t) => {
  const f = await fixture(t);
  await f.start();
  let coordinator = await f.connect();
  let worker = await f.connect();
  assert.match(await error(coordinator, 'confirm_project', { agent: 'coordinator', project_path: '/wrong/project' }), /Project mismatch/);
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const task = await call(coordinator, 'submit_task', { request_id: 'interrupted', title: 'Review', instructions: 'Read diff' });
  await call(worker, 'receive_task', {});
  await f.stop();
  await f.start();
  coordinator = await f.connect();
  worker = await f.connect();
  assert.equal((await call(coordinator, 'get_task', { task_id: task.id })).status, 'interrupted');
  assert.equal(await call(worker, 'receive_task', {}), null);
  await call(coordinator, 'resume_task', { task_id: task.id });
  assert.equal((await call(worker, 'receive_task', {})).id, task.id);
});
