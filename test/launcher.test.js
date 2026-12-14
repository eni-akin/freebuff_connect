import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const launcher = path.resolve('src/launcher.js');

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'freebuff-launcher-'));
  const project = path.join(dir, 'project');
  await mkdir(project);
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function run(operation, fields = {}) {
    const child = exec(process.execPath, [launcher], { env: { ...process.env, FREEBUFF_CONNECT_STATE: path.join(dir, 'state') } });
    child.child.stdin.end(JSON.stringify({ operation, project, ...fields }));
    const { stdout } = await child;
    return JSON.parse(stdout);
  }
  return { project, run };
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
