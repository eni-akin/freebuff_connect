import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';

const exec = promisify(execFile);
const launcher = path.resolve('src/launcher.js');
async function waitFor(f, predicate, seconds = 35) {
  let status;
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    status = await f.run('status');
    if (predicate(status)) return status;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.fail(JSON.stringify(status));
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'freebuff-launcher-'));
  const project = path.join(dir, 'project');
  await mkdir(project);
  await exec('git', ['init', '-q', project]);
  const credentialsFile = path.join(dir, 'tokens.env');
  await writeFile(credentialsFile, 'export BRIDGE_COORDINATOR_TOKEN=fixture-coordinator\nexport BRIDGE_WORKER_TOKEN=fixture-worker\n', { mode: 0o600 });
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  async function run(operation, fields = {}) {
    const child = exec(process.execPath, [launcher], { env: { ...process.env, FREEBUFF_CONNECT_STATE: path.join(dir, 'state'), FREEBUFF_CONNECT_PORT: String(port), FREEBUFF_CONNECT_IDLE_MS: '1500', FREEBUFF_CONNECT_CREDENTIALS: credentialsFile } });
    child.child.stdin.end(JSON.stringify({ operation, project, executionMode: 'automatic', ...fields }));
    const { stdout } = await child;
    return JSON.parse(stdout);
  }
  t.after(async () => {
    try {
      const inspected = await run('inspect');
      if (inspected.bridgeRunning) {
        await run('revoke');
        await run('stop');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    } finally {
      const label = 'local.freebuff-connect.' + createHash('sha256').update(path.join(dir, 'state')).digest('hex').slice(0, 16);
      try { await exec('/bin/launchctl', ['bootout', `gui/${process.getuid()}/${label}`]); } catch {}
      await rm(dir, { recursive: true, force: true });
    }
  });
  async function approve(worker) {
    const preview = await run('inspect', { worker });
    return run('approve', { fingerprint: preview.fingerprint, worker });
  }
  return { project, run, approve, dir, port };
}

test('project approval survives source edits and detects changed launch configuration', async (t) => {
  const f = await fixture(t);
  const preview = await f.run('inspect');
  assert.equal(preview.approved, false);
  assert.equal(preview.bridgeRunning, false);
  const approved = await f.run('approve', { fingerprint: preview.fingerprint });
  assert.equal(approved.approved, true);
  await writeFile(path.join(f.project, 'app.js'), 'source changes');
  assert.equal((await f.run('inspect')).approved, true);
  await mkdir(path.join(f.project, '.agents'));
  await writeFile(path.join(f.project, '.agents', 'mcp.json'), '{}');
  assert.equal((await f.run('inspect')).approved, false);
  assert.equal((await f.run('delegate', { requestId: 'one', title: 'Review' })).code, 'APPROVAL_REQUIRED');
});

test('changing an approved worker symlink target requires fresh approval', async t => {
  const f = await fixture(t);
  const first = path.join(f.dir, 'worker-one');
  const second = path.join(f.dir, 'worker-two');
  const command = path.join(f.dir, 'worker');
  await writeFile(first, '#!/bin/sh\nexit 0\n');
  await writeFile(second, '#!/bin/sh\nexit 0\n');
  await symlink(first, command);
  await f.approve({ command, args: [] });
  await rm(command);
  await symlink(second, command);
  assert.equal((await f.run('inspect')).approved, false);
});

test('cold delegations share one startup and reports survive idle shutdown without a worker', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'new.txt'), 'review');
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] });
  const [one, two, retry] = await Promise.all([
    f.run('delegate', { requestId: 'one', title: 'First review' }),
    f.run('delegate', { requestId: 'two', title: 'Second review' }),
    f.run('delegate', { requestId: 'one', title: 'First review' }),
  ]);
  assert.ok(one.task?.id, JSON.stringify(one));
  assert.equal(retry.task.id, one.task.id);
  assert.notEqual(two.task.id, one.task.id);
  let status;
  for (let i = 0; i < 80; i++) {
    status = await f.run('status');
    if (status.tasks?.filter(task => task.status === 'completed').length === 2) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(status.tasks.filter(task => task.status === 'completed').length, 2, JSON.stringify(status));
  assert.equal(new Set(status.tasks.map(task => task.id)).size, 2);
  const log = await f.run('logs');
  assert.match(log.output, /Enter a coding task/);
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.equal((await f.run('inspect')).bridgeRunning, false);
  const report = await f.run('report', { taskId: one.task.id });
  assert.equal(report.status.state, 'TASK_STATE_COMPLETED');
  assert.equal((await f.run('status')).workerRunning, false);
});

test('worker launch retries once while keeping the submitted task ID', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs'), '--fail-once'] });
  const result = await f.run('delegate', { requestId: 'retry', title: 'Retry review' });
  let status;
  for (let i = 0; i < 100; i++) {
    status = await f.run('status');
    if (status.tasks?.[0]?.status === 'completed') break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(status.tasks.length, 1);
  assert.equal(status.tasks[0].id, result.task.id);
  assert.equal(status.tasks[0].status, 'completed');
});

test('pause and revoke survive bridge restarts and reapproval permits fresh work', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] });
  await f.run('pause');
  const held = await f.run('delegate', { requestId: 'held', title: 'Held review' });
  assert.equal((await f.run('status')).workerRunning, false);
  await f.run('revoke');
  const canceled = await f.run('report', { taskId: held.task.id });
  assert.equal(canceled.status.state, 'TASK_STATE_CANCELED');
  assert.equal((await f.run('delegate', { requestId: 'denied', title: 'Denied' })).code, 'APPROVAL_REQUIRED');
  await f.run('stop');
  await new Promise(resolve => setTimeout(resolve, 300));
  await f.approve();
  const fresh = await f.run('delegate', { requestId: 'fresh', title: 'Fresh review' });
  assert.ok(fresh.task?.id, JSON.stringify(fresh));
  assert.notEqual(fresh.task.id, held.task.id);
  await f.run('cancel', { taskId: fresh.task.id });
});

test('two failed launches remain queued until retry and claimed crashes require resume', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs'), '--fail-always'] });
  const queued = await f.run('delegate', { requestId: 'failed', title: 'Failed startup' });
  const failed = await waitFor(f, s => s.launchFailures === 2 && !s.workerRunning);
  assert.equal(failed.tasks[0].id, queued.task.id);
  assert.equal(failed.tasks[0].status, 'queued');
  assert.match(failed.workerError, /before claiming/);
  await writeFile(path.join(f.project, '.git', 'allow-worker'), 'retry permitted');
  await f.run('retry');
  await waitFor(f, s => s.tasks[0].status === 'completed');
  await f.run('stop');
  await new Promise(resolve => setTimeout(resolve, 300));
  await rm(path.join(f.project, '.git', 'worker-attempts'));
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs'), '--crash-once'] });
  const claimed = await f.run('delegate', { requestId: 'crashed', title: 'Crashed review' });
  const interrupted = await waitFor(f, s => s.tasks.some(task => task.id === claimed.task.id && task.status === 'interrupted'));
  assert.match(interrupted.workerError, /Explicit resume/);
  assert.equal((await f.run('report', { taskId: claimed.task.id })).status.state, 'TASK_STATE_INPUT_REQUIRED');
  await f.run('resume', { taskId: claimed.task.id });
  await waitFor(f, s => s.tasks.some(task => task.id === claimed.task.id && task.status === 'completed'));
});

test('clarification keeps the bridge alive and an answer continues the worker', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs'), '--clarify'] });
  const submitted = await f.run('delegate', { requestId: 'clarification', title: 'Question review' });
  await waitFor(f, s => s.tasks[0].status === 'awaiting_clarification');
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal((await f.run('inspect')).bridgeRunning, true);
  await f.run('reply', { taskId: submitted.task.id, answer: 'Focus on arithmetic' });
  await waitFor(f, s => s.tasks[0].status === 'completed');
});

test('an idle bridge switches projects and unfinished work prevents a switch', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] });
  const other = path.join(f.dir, 'other');
  await mkdir(other);
  await exec('git', ['init', '-q', other]);
  const preview = await f.run('inspect', { project: other, worker: { command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] } });
  await f.run('approve', { project: other, fingerprint: preview.fingerprint, worker: preview.worker });
  await f.run('pause');
  const held = await f.run('delegate', { requestId: 'hold', title: 'Held review' });
  assert.equal((await f.run('status', { project: other })).code, 'PROJECT_BUSY');
  await f.run('cancel', { taskId: held.task.id });
  const switched = await f.run('status', { project: other });
  assert.equal(switched.project, await realpath(other));
  assert.equal(switched.workerRunning, false);
  await f.run('stop', { project: other });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal((await f.run('status')).pickupMode, 'paused');
});

test('revoke requests cancellation of a claimed review and preserves its readable record', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs'), '--clarify'] });
  const review = await f.run('delegate', { requestId: 'revoke-active', title: 'Active review' });
  await waitFor(f, s => s.tasks[0].status === 'awaiting_clarification');
  const revoked = await f.run('revoke');
  assert.equal(revoked.tasks[0].cancellation_requested, true);
  await waitFor(f, s => s.tasks[0].status === 'cancelled');
  assert.equal((await f.run('report', { taskId: review.task.id })).status.state, 'TASK_STATE_CANCELED');
  assert.equal((await f.run('inspect')).approved, false);
});

test('a provider refusal blocks automatic and explicit launch retries across bridge restarts', async (t) => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs'), '--provider-refusal'] });
  const review = await f.run('delegate', { requestId: 'provider-refused', title: 'Blocked review' });
  const blocked = await waitFor(f, s => Boolean(s.providerBlock) && !s.workerRunning);
  assert.equal(blocked.tasks[0].id, review.task.id);
  assert.equal(blocked.tasks[0].status, 'queued');
  assert.equal((await f.run('retry')).code, 'PROVIDER_BLOCKED');
  assert.equal((await f.run('delegate', { requestId: 'no-retry', title: 'No retry' })).code, 'PROVIDER_BLOCKED');
  const other = path.join(f.dir, 'other');
  await mkdir(other);
  await exec('git', ['init', '-q', other]);
  const inspected = await f.run('inspect', { project: other, worker: { command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] } });
  await f.run('approve', { project: other, worker: inspected.worker, fingerprint: inspected.fingerprint });
  assert.equal((await f.run('delegate', { project: other, requestId: 'other-project', title: 'Other review' })).code, 'PROVIDER_BLOCKED');
  await f.run('cancel', { taskId: review.task.id });
  await f.run('stop');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok((await f.run('status')).providerBlock);
  assert.equal((await f.run('status')).workerRunning, false);
});


test('manual delegation preserves the provider guard, returns executable instructions, and claims only the selected task', async t => {
  const f = await fixture(t);
  const stub = path.join(f.dir, "human's terminal.mjs");
  const marker = path.join(f.dir, 'terminal-result.json');
  await writeFile(stub, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ args: process.argv.slice(2), authorized: process.env.BRIDGE_WORKER_AUTHORIZATION === 'Bearer fixture-worker', coordinator: Boolean(process.env.BRIDGE_COORDINATOR_TOKEN) }));`);
  await f.approve({ command: process.execPath, args: [stub] });
  const guardFile = path.join(f.dir, 'worker-execution-block.json');
  const guard = JSON.stringify({ reason: 'Provider refused automatic execution' });
  await writeFile(guardFile, guard);
  const manual = (operation, fields = {}) => f.run(operation, { executionMode: 'manual', ...fields });
  const one = await manual('delegate', { requestId: 'manual-one', title: 'First review' });
  const two = await manual('delegate', { requestId: 'manual-two', title: 'Second review' });
  const again = await manual('delegate', { requestId: 'manual-two', title: 'Second review' });
  assert.equal(again.task.id, two.task.id);
  assert.equal(two.handoff.taskId, two.task.id);
  assert.match(two.handoff.prompt, new RegExp(two.task.id));
  assert.match(two.handoff.prompt, /end this turn/);
  assert.equal((await manual('handoff', { taskId: two.task.id })).terminalCommand, two.handoff.terminalCommand);
  // Execute only a local stand-in to verify quoting and credential setup.
  await exec('/bin/sh', ['-c', two.handoff.terminalCommand]);
  const terminal = JSON.parse(await readFile(marker, 'utf8'));
  assert.deepEqual(terminal, { args: ['--cwd', await realpath(f.project)], authorized: true, coordinator: false });
  await new Promise(resolve => setTimeout(resolve, 700));
  const status = await manual('status');
  assert.equal(status.executionMode, 'manual');
  assert.equal(status.workerRunning, false);
  assert.equal(status.launchFailures, 2);
  assert.ok(status.tasks.every(task => task.status === 'queued'));
  assert.equal((await f.run('delegate', { requestId: 'blocked', title: 'Blocked' })).code, 'PROVIDER_BLOCKED');
  const client = new Client({ name: 'human-review-fixture', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${f.port}/mcp`), { requestInit: { headers: { Authorization: 'Bearer fixture-worker' } } }));
  t.after(() => client.close());
  async function call(name, args) { return client.callTool({ name, arguments: args }); }
  await call('confirm_project', { agent: 'worker', project_path: await realpath(f.project) });
  assert.equal((await call('receive_task', {})).isError, true);
  const claimed = JSON.parse((await call('receive_task', { task_id: two.task.id })).content[0].text);
  assert.equal(claimed.id, two.task.id);
  assert.equal((await call('receive_task', { task_id: one.task.id })).isError, true);
  assert.equal(JSON.parse((await call('receive_task', { task_id: two.task.id })).content[0].text).id, two.task.id);
  const complete = await call('complete_task', { task_id: two.task.id, result: { summary: 'Human-started fixture review', findings: [], checks: [], unverified: [], reviewed_files: claimed.review_input.changes.map(change => change.path) } });
  assert.ok(!complete.isError, JSON.stringify(complete));
  assert.equal((await manual('report', { taskId: two.task.id })).status.state, 'TASK_STATE_COMPLETED');
  assert.equal((await manual('status')).tasks.find(task => task.id === one.task.id).status, 'queued');
  assert.equal((await call('receive_task', {})).isError, true);
  await manual('cancel', { taskId: one.task.id });
  await manual('stop');
  await new Promise(resolve => setTimeout(resolve, 500));
  const report = await manual('report', { taskId: two.task.id });
  assert.equal(report.status.state, 'TASK_STATE_COMPLETED');
  assert.equal((await manual('status')).workerRunning, false);
  assert.equal(await readFile(guardFile, 'utf8'), guard);
});


test('manual mode never launches an approved worker even without a provider block', async t => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] });
  const queued = await f.run('delegate', { executionMode: 'manual', requestId: 'manual', title: 'User starts this review' });
  assert.ok(queued.handoff, JSON.stringify(queued));
  await f.run('unpause', { executionMode: 'manual' });
  await f.run('retry', { executionMode: 'manual' });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const status = await f.run('status');
  assert.equal(status.executionMode, 'manual');
  assert.equal(status.workerRunning, false);
  assert.equal(status.launchFailures, 0);
  assert.equal(status.tasks[0].status, 'queued');
  await assert.rejects(readFile(path.join(f.project, '.git', 'worker-attempts')), { code: 'ENOENT' });
});

test('approved project delegates a general task with task-specific handoff', async t => {
  const f = await fixture(t);
  await f.approve({ command: process.execPath, args: [path.resolve('fixtures/worker.mjs')] });
  const task = await f.run('delegate', { executionMode: 'manual', kind: 'task', requestId: 'fix-one', title: 'Fix calculator', instructions: 'Fix arithmetic and run tests' });
  assert.ok(task.task?.id, JSON.stringify(task));
  assert.match(task.handoff.prompt, /edit files, run commands and tests/);
  assert.doesNotMatch(task.handoff.prompt, /Review only this task/);
  assert.equal((await f.run('handoff', { executionMode: 'manual', taskId: task.task.id })).prompt, task.handoff.prompt);
  const status = await f.run('status', { executionMode: 'manual' });
  assert.equal(status.workerRunning, false);
  assert.equal(status.tasks[0].kind, 'task');
  await f.run('cancel', { executionMode: 'manual', taskId: task.task.id });
});
