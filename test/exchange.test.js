import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startBridge } from '../src/server.js';

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'freebuff-bridge-'));
  await mkdir(path.join(dir, 'project'));
  const project = await realpath(path.join(dir, 'project'));
  const db = path.join(dir, 'tasks.sqlite');
  let bridge;
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    if (bridge) await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function start() {
    bridge = await startBridge({ project, db, port: 0, roleTokens: { coordinator: 'test-coordinator-token', worker: 'test-worker-token' } });
    return bridge;
  }
  async function stop() {
    await bridge.close();
    bridge = undefined;
  }
  async function connect(role = 'coordinator') {
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    const token = role === 'coordinator' ? 'test-coordinator-token' : role === 'worker' ? 'test-worker-token' : role;
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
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

async function a2a(bridge, route, { method = 'GET', token = 'test-coordinator-token', body } = {}) {
  const response = await fetch(new URL(route, bridge.url), { method, headers: {
    'A2A-Version': '1.0', Authorization: `Bearer ${token}`,
    ...(body ? { 'Content-Type': 'application/a2a+json' } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
}

test('A2A review is completed through MCP and retrieved with the same task ID', async (t) => {
  const f = await fixture(t);
  execFileSync('git', ['init', '-q', f.project]);
  await writeFile(path.join(f.project, 'new.txt'), 'review me');
  const bridge = await f.start();
  const card = await a2a(bridge, '/.well-known/agent-card.json', { token: 'invalid' });
  assert.equal(card.status, 200);
  assert.equal(card.body.skills[0].id, 'review');
  assert.equal(await a2a(bridge, '/tasks/123', { token: 'invalid' }).then(r => r.status), 401);
  const worker = await f.connect('worker');
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const request = { message: { messageId: 'a2a-one', role: 'ROLE_USER', parts: [{ data: {
    operation: 'review', project: f.project, title: 'Review changes', instructions: 'Check the new file',
  } }] } };
  const submitted = await a2a(bridge, '/message:send', { method: 'POST', body: request });
  assert.equal(submitted.status, 200);
  const id = submitted.body.task.id;
  assert.equal(submitted.body.task.status.state, 'TASK_STATE_SUBMITTED');
  assert.equal((await a2a(bridge, '/message:send', { method: 'POST', body: request })).body.task.id, id);
  const conflict = structuredClone(request);
  conflict.message.parts[0].data.instructions = 'Different request';
  const conflictingResponse = await a2a(bridge, '/message:send', { method: 'POST', body: conflict });
  assert.equal(conflictingResponse.status, 409);
  assert.equal(conflictingResponse.body.error.code, 409);
  const assignment = await call(worker, 'receive_task', {});
  assert.equal(assignment.id, id);
  assert.deepEqual(assignment.review_input.changes.map(change => change.path), ['new.txt']);
  await call(worker, 'complete_task', { task_id: id, result: { summary: 'New file checked', findings: [], checks: ['Read new.txt'], unverified: [], reviewed_files: ['new.txt'] } });
  const completed = await a2a(bridge, `/tasks/${id}`);
  assert.equal(completed.body.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(completed.body.artifacts[0].parts[0].text, 'New file checked');
  assert.equal(completed.body.artifacts[0].parts[1].data.reviewed_input.changed_during_review, false);
  const coordinator = await f.connect();
  assert.equal((await call(coordinator, 'get_task', { task_id: id })).result.summary, 'New file checked');
});

test('A2A general task carries its objective and execution result through MCP', async (t) => {
  const f = await fixture(t);
  const bridge = await f.start();
  const card = await a2a(bridge, '/.well-known/agent-card.json');
  assert.ok(card.body.skills.some(skill => skill.id === 'task'));
  const submitted = await a2a(bridge, '/message:send', { method: 'POST', body: { message: {
    messageId: 'build-one', role: 'ROLE_USER', parts: [{ data: {
      operation: 'task', project: f.project, title: 'Fix the bug', instructions: 'Fix the calculator and test it',
    } }],
  } } });
  assert.equal(submitted.status, 200);
  const id = submitted.body.task.id;
  const worker = await f.connect('worker');
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const claimed = await call(worker, 'receive_task', { task_id: id });
  assert.equal(claimed.kind, 'task');
  assert.equal(claimed.instructions, 'Fix the calculator and test it');
  await call(worker, 'report_progress', { task_id: id, summary: 'Fix committed', completed_actions: ['Committed abc123'], remaining: ['Open PR'] });
  assert.deepEqual((await a2a(bridge, `/tasks/${id}`)).body.metadata.progress.completed_actions, ['Committed abc123']);
  await call(worker, 'report_progress', { task_id: id, summary: 'PR opened', completed_actions: ['Opened PR'], remaining: [] });
  assert.deepEqual((await a2a(bridge, `/tasks/${id}`)).body.metadata.progressHistory.map(update => update.summary), ['Fix committed', 'PR opened']);
  await call(worker, 'complete_task', { task_id: id, result: {
    summary: 'Fixed calculator', findings: [], checks: ['Tests passed'], unverified: [],
    changed_files: ['calculator.js'], commits: ['abc123'], pull_requests: ['https://example.test/pr/1'],
  } });
  const completed = await a2a(bridge, `/tasks/${id}`);
  assert.equal(completed.body.artifacts[0].artifactId, 'task-result');
  assert.deepEqual(completed.body.artifacts[0].parts[1].data.changed_files, ['calculator.js']);
});

test('interrupted general task needs a recorded reconciliation before resume', async t => {
  const f = await fixture(t);
  let bridge = await f.start();
  const submitted = await a2a(bridge, '/message:send', { method: 'POST', body: { message: {
    messageId: 'resume-task', role: 'ROLE_USER', parts: [{ data: { operation: 'task', project: f.project, title: 'Publish', instructions: 'Publish authorized release' } }],
  } } });
  const id = submitted.body.task.id;
  const worker = await f.connect('worker');
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  await call(worker, 'receive_task', { task_id: id });
  await call(worker, 'report_progress', { task_id: id, summary: 'Release submitted', completed_actions: ['Sent publication request'], remaining: ['Confirm outcome'] });
  await call(worker, 'report_progress', { task_id: id, summary: 'Checking outcome', completed_actions: [], remaining: ['Confirm outcome'] });
  await f.stop();
  bridge = await f.start();
  const resume = reconciliation => a2a(bridge, '/message:send', { method: 'POST', body: { message: {
    messageId: 'resume-attempt', taskId: id, role: 'ROLE_USER', parts: [{ data: { operation: 'resume', reconciliation } }],
  } } });
  assert.equal((await resume()).status, 400);
  assert.deepEqual((await a2a(bridge, `/tasks/${id}`)).body.metadata.progressHistory[0].completed_actions, ['Sent publication request']);
  assert.equal((await resume('Checked the release registry; publication did not complete')).status, 200);
});

test('A2A clarification, restart resume, and acknowledged cancellation share MCP state', async (t) => {
  const f = await fixture(t);
  execFileSync('git', ['init', '-q', f.project]);
  let bridge = await f.start();
  const worker = await f.connect('worker');
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const submit = (messageId) => a2a(bridge, '/message:send', { method: 'POST', body: { message: { messageId, role: 'ROLE_USER', parts: [{ data: { operation: 'review', project: f.project, title: 'Review' } }] } } });
  const id = (await submit('control-one')).body.task.id;
  await call(worker, 'receive_task', {});
  await call(worker, 'request_clarification', { task_id: id, message: 'Which area matters?' });
  assert.match((await a2a(bridge, `/tasks/${id}`)).body.status.message.parts[0].text, /Which area/);
  const answer = await a2a(bridge, '/message:send', { method: 'POST', body: { message: { messageId: 'answer-one', taskId: id, role: 'ROLE_USER', parts: [{ data: { answer: 'Error handling' } }] } } });
  assert.equal(answer.body.task.status.state, 'TASK_STATE_WORKING');
  await f.stop();
  bridge = await f.start();
  assert.equal((await a2a(bridge, `/tasks/${id}`)).body.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.ok((await a2a(bridge, `/tasks/${id}`)).body.metadata.bridgeHistory.some(event => event.status === 'interrupted'));
  const resumed = await a2a(bridge, '/message:send', { method: 'POST', body: { message: { messageId: 'resume-one', taskId: id, role: 'ROLE_USER', parts: [{ data: { operation: 'resume' } }] } } });
  assert.equal(resumed.body.task.id, id);
  assert.equal(resumed.body.task.status.state, 'TASK_STATE_SUBMITTED');
  const queued = (await submit('control-two')).body.task.id;
  assert.equal((await a2a(bridge, `/tasks/${queued}:cancel`, { method: 'POST' })).body.status.state, 'TASK_STATE_CANCELED');
  const workerAfterRestart = await f.connect('worker');
  assert.equal((await call(workerAfterRestart, 'receive_task', {})).id, id);
  const pending = await a2a(bridge, `/tasks/${id}:cancel`, { method: 'POST' });
  assert.equal(pending.body.status.state, 'TASK_STATE_WORKING');
  assert.equal(pending.body.metadata.cancellationRequested, true);
  await call(workerAfterRestart, 'acknowledge_cancellation', { task_id: id });
  assert.equal((await a2a(bridge, `/tasks/${id}`)).body.status.state, 'TASK_STATE_CANCELED');
});

test('A2A rejects invalid submissions without queueing work', async (t) => {
  const f = await fixture(t);
  execFileSync('git', ['init', '-q', f.project]);
  const bridge = await f.start();
  const worker = await f.connect('worker');
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const submit = (messageId, data) => a2a(bridge, '/message:send', { method: 'POST', body: { message: { messageId, role: 'ROLE_USER', parts: [{ data }] } } });
  assert.equal((await submit('wrong-project', { operation: 'review', project: '/wrong', title: 'Review' })).status, 400);
  assert.equal((await submit('wrong-operation', { operation: 'implement', project: f.project, title: 'Build' })).status, 400);
  assert.equal(await call(worker, 'receive_task', {}), null);
  assert.equal((await a2a(bridge, '/message:send', { method: 'POST', token: 'bad', body: { message: { messageId: 'unauthorized', role: 'ROLE_USER', parts: [{ data: { operation: 'review', project: f.project, title: 'Review' } }] } } })).status, 401);
  assert.equal(await call(worker, 'receive_task', {}), null);
});

test('two assignments complete in order with correlated results across restart', async (t) => {
  const f = await fixture(t);
  await f.start();
  let coordinator = await f.connect();
  let worker = await f.connect('worker');
  assert.deepEqual(await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project }), { project_path: f.project, confirmed: true });
  assert.deepEqual(await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project }), { project_path: f.project, confirmed: true });

  const one = await call(coordinator, 'submit_task', { request_id: 'review-1', title: 'First review', instructions: 'Review alpha' });
  const two = await call(coordinator, 'submit_task', { request_id: 'review-2', title: 'Second review', instructions: 'Review beta' });
  assert.notEqual(one.id, two.id);
  assert.equal((await call(coordinator, 'submit_task', { request_id: 'review-1', title: 'First review', instructions: 'Review alpha' })).id, one.id);

  await f.stop();
  await f.start();
  coordinator = await f.connect();
  worker = await f.connect('worker');
  assert.equal((await call(coordinator, 'get_task', { task_id: one.id })).status, 'queued');
  assert.equal((await call(worker, 'receive_task', {})).id, one.id);
  assert.equal((await call(worker, 'receive_task', {})).id, one.id);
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
  const firstWorker = await f.connect('worker');
  const secondWorker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(firstWorker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const task = await call(coordinator, 'submit_task', { request_id: 'same', title: 'Review', instructions: 'Read diff' });
  const received = await Promise.all([call(firstWorker, 'receive_task', {}), call(secondWorker, 'receive_task', {})]);
  assert.deepEqual(received.map(value => value?.id).sort(), [task.id, task.id]);
  assert.match(await error(coordinator, 'submit_task', { request_id: 'same', title: 'Different', instructions: 'Read diff' }), /already used/);
  assert.equal((await call(coordinator, 'get_task', { task_id: task.id })).status, 'active');
});

test('restart interrupts claimed work until explicit resumption', async (t) => {
  const f = await fixture(t);
  await f.start();
  let coordinator = await f.connect();
  let worker = await f.connect('worker');
  assert.match(await error(coordinator, 'confirm_project', { agent: 'coordinator', project_path: '/wrong/project' }), /Project mismatch/);
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const task = await call(coordinator, 'submit_task', { request_id: 'interrupted', title: 'Review', instructions: 'Read diff' });
  await call(worker, 'receive_task', {});
  await f.stop();
  await f.start();
  coordinator = await f.connect();
  worker = await f.connect('worker');
  assert.equal((await call(coordinator, 'get_task', { task_id: task.id })).status, 'interrupted');
  assert.equal(await call(worker, 'receive_task', {}), null);
  await call(coordinator, 'resume_task', { task_id: task.id });
  assert.equal((await call(worker, 'receive_task', {})).id, task.id);
});

test('clarification stays attached to its task and is visible after restart', async (t) => {
  const f = await fixture(t);
  await f.start();
  let coordinator = await f.connect();
  let worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const first = await call(coordinator, 'submit_task', { request_id: 'clarify-1', title: 'Review', instructions: 'Check changes' });
  const second = await call(coordinator, 'submit_task', { request_id: 'clarify-2', title: 'Other', instructions: 'Check other changes' });
  await call(worker, 'receive_task', {});
  const asked = await call(worker, 'request_clarification', { task_id: first.id, message: 'Which commit?' });
  assert.equal(asked.status, 'awaiting_clarification');
  assert.deepEqual(asked.messages.map(({ agent, message }) => ({ agent, message })), [{ agent: 'worker', message: 'Which commit?' }]);
  assert.deepEqual((await call(coordinator, 'get_task', { task_id: second.id })).messages, []);
  const answered = await call(coordinator, 'reply_clarification', { task_id: first.id, message: 'Use the worktree diff.' });
  assert.equal(answered.status, 'active');
  await f.stop();
  await f.start();
  coordinator = await f.connect();
  worker = await f.connect('worker');
  const saved = await call(worker, 'get_task', { agent: 'worker', task_id: first.id });
  assert.equal(saved.status, 'interrupted');
  assert.deepEqual(saved.messages.map(({ agent, message }) => ({ agent, message })), [
    { agent: 'worker', message: 'Which commit?' },
    { agent: 'coordinator', message: 'Use the worktree diff.' },
  ]);
});

test('cancelled queued work is skipped and running cancellation waits for acknowledgement', async (t) => {
  const f = await fixture(t);
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const queued = await call(coordinator, 'submit_task', { request_id: 'cancel-queued', title: 'Old', instructions: 'Review old' });
  const running = await call(coordinator, 'submit_task', { request_id: 'cancel-running', title: 'Current', instructions: 'Review current' });
  assert.equal((await call(coordinator, 'request_cancellation', { task_id: queued.id })).status, 'cancelled');
  assert.equal((await call(worker, 'receive_task', {})).id, running.id);
  const pending = await call(coordinator, 'request_cancellation', { task_id: running.id });
  assert.equal(pending.status, 'active');
  assert.equal(pending.cancellation_requested, true);
  assert.match(await error(worker, 'complete_task', { task_id: running.id, result: { summary: 'Done', findings: [], checks: [], unverified: [] } }), /cancellation requested/);
  const acknowledged = await call(worker, 'acknowledge_cancellation', { task_id: running.id });
  assert.equal(acknowledged.status, 'cancelled');
  assert.equal(acknowledged.cancellation_requested, false);
  assert.deepEqual(acknowledged.history.map(({ status }) => status), ['queued', 'active', 'cancellation_requested', 'cancelled']);
  assert.equal(await call(worker, 'receive_task', {}), null);
});

test('pending cancellation survives restart and interrupted work cannot resume until acknowledged', async (t) => {
  const f = await fixture(t);
  await f.start();
  let coordinator = await f.connect();
  let worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const task = await call(coordinator, 'submit_task', { request_id: 'cancel-restart', title: 'Review', instructions: 'Read diff' });
  await call(worker, 'receive_task', {});
  await call(coordinator, 'request_cancellation', { task_id: task.id });
  await f.stop();
  await f.start();
  coordinator = await f.connect();
  worker = await f.connect('worker');
  const saved = await call(coordinator, 'get_task', { task_id: task.id });
  assert.equal(saved.status, 'interrupted');
  assert.equal(saved.cancellation_requested, true);
  assert.equal(await call(worker, 'receive_task', {}), null);
  assert.match(await error(coordinator, 'resume_task', { task_id: task.id }), /not resumable/);
  assert.equal((await call(worker, 'acknowledge_cancellation', { task_id: task.id })).status, 'cancelled');
});

test('review report identifies tracked and new input and flags changes during review', async (t) => {
  const f = await fixture(t);
  execFileSync('git', ['init', '-q', f.project]);
  execFileSync('git', ['-C', f.project, 'config', 'user.name', 'Bridge Test']);
  execFileSync('git', ['-C', f.project, 'config', 'user.email', 'bridge@example.test']);
  await writeFile(path.join(f.project, 'tracked.txt'), 'original\n');
  execFileSync('git', ['-C', f.project, 'add', 'tracked.txt']);
  execFileSync('git', ['-C', f.project, 'commit', '-qm', 'initial']);
  await writeFile(path.join(f.project, 'tracked.txt'), 'changed\n');
  await writeFile(path.join(f.project, 'new.txt'), 'new\n');
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const submitted = await call(coordinator, 'submit_review', { request_id: 'review-input', title: 'Review changes', instructions: 'Inspect all changes' });
  const claimed = await call(worker, 'receive_task', {});
  assert.equal(claimed.id, submitted.id);
  assert.deepEqual(claimed.review_input.changes.map(({ path }) => path), ['new.txt', 'tracked.txt']);
  assert.ok(claimed.review_input.fingerprint);
  assert.equal(await readFile(path.join(f.project, 'tracked.txt'), 'utf8'), 'changed\n');
  assert.equal(await readFile(path.join(f.project, 'new.txt'), 'utf8'), 'new\n');
  await writeFile(path.join(f.project, 'new.txt'), 'changed during review\n');
  const completed = await call(worker, 'complete_task', { task_id: claimed.id, result: {
    summary: 'One tracked change and one new file reviewed',
    findings: [{ file: 'tracked.txt', line: 1, message: 'Example finding' }],
    checks: ['Read both files'], unverified: [], reviewed_files: ['new.txt', 'tracked.txt'],
  } });
  assert.equal(completed.result.reviewed_input.changed_during_review, true);
  assert.deepEqual(completed.result.reviewed_input.changes.map(({ path }) => path), ['new.txt', 'tracked.txt']);
  assert.equal((await call(coordinator, 'get_task', { task_id: claimed.id })).result.reviewed_input.changed_during_review, true);
  assert.equal(await readFile(path.join(f.project, 'tracked.txt'), 'utf8'), 'changed\n');
  assert.equal(await readFile(path.join(f.project, 'new.txt'), 'utf8'), 'changed during review\n');
});

test('review completion requires every changed file to be accounted for', async (t) => {
  const f = await fixture(t);
  execFileSync('git', ['init', '-q', f.project]);
  await writeFile(path.join(f.project, 'new.txt'), 'review me\n');
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  await call(coordinator, 'submit_review', { request_id: 'missing-file', title: 'Review', instructions: 'Inspect changes' });
  const claimed = await call(worker, 'receive_task', {});
  assert.match(await error(worker, 'complete_task', { task_id: claimed.id, result: {
    summary: 'Incomplete', findings: [], checks: [], unverified: [], reviewed_files: [],
  } }), /new.txt/);
});

test('MCP roles are bound to credentials rather than claimed agent names', async (t) => {
  const f = await fixture(t);
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await assert.rejects(f.connect('invalid-token'));
  assert.match(await error(worker, 'confirm_project', { agent: 'coordinator', project_path: f.project }), /role|coordinator|credential/i);
  assert.match(await error(worker, 'submit_task', { request_id: 'spoof', title: 'Spoof', instructions: 'No' }), /role|coordinator|permission/i);
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  assert.match(await error(coordinator, 'receive_task', {}), /role|worker|permission/i);
  assert.match(await error(coordinator, 'get_task', { agent: 'worker', task_id: '00000000-0000-4000-8000-000000000000' }), /role|worker|permission/i);
});

test('worker can retrieve the active assignment after a lost receive response', async (t) => {
  const f = await fixture(t);
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  const submitted = await call(coordinator, 'submit_task', { request_id: 'lost-response', title: 'Recover me', instructions: 'Read this' });
  await call(worker, 'receive_task', {});
  const recovered = await call(worker, 'receive_task', {});
  assert.equal(recovered.id, submitted.id);
  assert.equal(recovered.status, 'active');
});

test('review detects index changes even when the worktree bytes stay the same', async (t) => {
  const f = await fixture(t);
  execFileSync('git', ['init', '-q', f.project]);
  await writeFile(path.join(f.project, 'item.txt'), 'base\n');
  execFileSync('git', ['-C', f.project, 'add', 'item.txt']);
  execFileSync('git', ['-C', f.project, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'initial']);
  await writeFile(path.join(f.project, 'item.txt'), 'first staged\n');
  execFileSync('git', ['-C', f.project, 'add', 'item.txt']);
  await writeFile(path.join(f.project, 'item.txt'), 'worktree\n');
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  await call(coordinator, 'submit_review', { request_id: 'index-change', title: 'Review index', instructions: 'Read changes' });
  const claimed = await call(worker, 'receive_task', {});
  const nextBlob = execFileSync('git', ['-C', f.project, 'hash-object', '-w', '--stdin'], { input: 'second staged\n', encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', f.project, 'update-index', '--cacheinfo', `100644,${nextBlob},item.txt`]);
  const completed = await call(worker, 'complete_task', { task_id: claimed.id, result: { summary: 'Read item', findings: [], checks: ['Read item.txt'], unverified: [], reviewed_files: ['item.txt'] } });
  assert.equal(completed.result.reviewed_input.changed_during_review, true);
});

test('dirty submodule is listed in review input without reading it as a file', async (t) => {
  const f = await fixture(t);
  const nested = path.join(path.dirname(f.project), 'nested-source');
  await mkdir(nested);
  execFileSync('git', ['init', '-q', nested]);
  await writeFile(path.join(nested, 'item.txt'), 'base\n');
  execFileSync('git', ['-C', nested, 'add', 'item.txt']);
  execFileSync('git', ['-C', nested, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'initial']);
  execFileSync('git', ['init', '-q', f.project]);
  execFileSync('git', ['-C', f.project, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', nested, 'nested']);
  execFileSync('git', ['-C', f.project, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'submodule']);
  await writeFile(path.join(f.project, 'nested', 'item.txt'), 'dirty\n');
  await f.start();
  const coordinator = await f.connect();
  const worker = await f.connect('worker');
  await call(coordinator, 'confirm_project', { agent: 'coordinator', project_path: f.project });
  await call(worker, 'confirm_project', { agent: 'worker', project_path: f.project });
  await call(coordinator, 'submit_review', { request_id: 'submodule', title: 'Review submodule', instructions: 'Read changes' });
  const claimed = await call(worker, 'receive_task', {});
  assert.deepEqual(claimed.review_input.changes.map(change => change.path), ['nested']);
  assert.ok(claimed.review_input.changes[0].sha256);
  await writeFile(path.join(f.project, 'nested', 'item.txt'), 'changed again\n');
  const completed = await call(worker, 'complete_task', { task_id: claimed.id, result: {
    summary: 'Reviewed submodule', findings: [], checks: ['Read nested/item.txt'], unverified: [], reviewed_files: ['nested'],
  } });
  assert.equal(completed.result.reviewed_input.changed_during_review, true);
});
