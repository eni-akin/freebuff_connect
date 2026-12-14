import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';

const exec = promisify(execFile);
const launcher = path.resolve('src/launcher.js');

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
    child.child.stdin.end(JSON.stringify({ operation, project, ...fields }));
    const { stdout } = await child;
    return JSON.parse(stdout);
  }
  t.after(async () => {
    const inspected = await run('inspect');
    if (inspected.bridgeRunning) {
      await run('revoke');
      await run('stop');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    await rm(dir, { recursive: true, force: true });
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
  assert.match(log.output, /Fixture/);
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
