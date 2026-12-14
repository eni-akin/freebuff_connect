import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { stateRoot, projectConfig, readJson, saveJson, processAlive, credentials, delay } from './launch-config.js';

async function locked(fn) {
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const lock = path.join(stateRoot, 'launcher.lock');
  const ownerFile = path.join(lock, 'owner.json');
  for (let i = 0; i < 200; i++) {
    try { await mkdir(lock); await saveJson(ownerFile, { pid: process.pid }); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = await readJson(ownerFile);
      if (owner && !processAlive(owner.pid)) { await rm(lock, { recursive: true, force: true }); continue; }
      if (i === 199) throw new Error('Launcher is busy. Retry the same request ID.');
      await delay(100);
    }
  }
  try { return await fn(); } finally { await rm(lock, { recursive: true, force: true }); }
}

async function api(active, route, body) {
  const tokens = await credentials();
  const response = await fetch(`http://127.0.0.1:${active.port}${route}`, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${tokens.BRIDGE_COORDINATOR_TOKEN}`, 'A2A-Version': '1.0', 'Content-Type': 'application/a2a+json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? result.error ?? 'Bridge request failed');
  return result;
}

async function ensureBridge(config) {
  let active = await readJson(path.join(stateRoot, 'active.json'));
  if (active && processAlive(active.pid)) {
    const status = await api(active, '/local/status');
    if (status.instance !== active.instance || status.project !== active.project) throw new Error('Running bridge identity does not match the launcher');
    if (active.project === config.project && status.fingerprint === config.fingerprint) return active;
    if (status.workerRunning || status.tasks.some(task => ['queued', 'active', 'awaiting_clarification', 'interrupted'].includes(task.status))) {
      const error = new Error(`Project is busy: ${active.project}. Ask how to proceed before switching.`);
      error.code = 'PROJECT_BUSY';
      throw error;
    }
    await api(active, '/local/action', { operation: 'stop' });
    for (let i = 0; i < 100 && processAlive(active.pid); i++) await delay(100);
    if (processAlive(active.pid)) throw new Error('Previous bridge has not stopped');
  }
  const port = Number(process.env.FREEBUFF_CONNECT_PORT || 3999);
  const idleMs = Number(process.env.FREEBUFF_CONNECT_IDLE_MS || 600000);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isFinite(idleMs) || idleMs <= 0) throw new Error('Invalid port or idle timeout');
  // Refuse an unrelated listener, including an older manually started pilot bridge.
  try {
    await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(500) });
    throw new Error(`Port ${port} is already occupied. Stop the existing bridge explicitly before migration.`);
  } catch (error) { if (!error.cause && error.name !== 'TimeoutError') throw error; }
  await credentials();
  const instance = randomUUID();
  const boot = path.join(config.directory, 'boot.json');
  await saveJson(boot, { project: config.project, directory: config.directory, worker: config.worker, fingerprint: config.fingerprint, port, idleMs, instance });
  const label = 'local.freebuff-connect.' + createHash('sha256').update(stateRoot).digest('hex').slice(0, 16);
  try { execFileSync('/bin/launchctl', ['remove', label], { stdio: 'ignore' }); } catch {}
  const environment = [`FREEBUFF_CONNECT_STATE=${stateRoot}`, `PATH=${process.env.PATH}`];
  if (process.env.FREEBUFF_CONNECT_CREDENTIALS) environment.push(`FREEBUFF_CONNECT_CREDENTIALS=${process.env.FREEBUFF_CONNECT_CREDENTIALS}`);
  execFileSync('/bin/launchctl', ['submit', '-l', label, '-o', path.join(config.directory, 'bridge.log'), '-e', path.join(config.directory, 'bridge.err'), '--', '/usr/bin/env', ...environment, process.execPath, fileURLToPath(new URL('./managed-bridge.js', import.meta.url)), boot], { stdio: 'pipe' });
  for (let i = 0; i < 100; i++) {
    active = await readJson(path.join(stateRoot, 'active.json'));
    if (active?.instance === instance && processAlive(active.pid)) {
      const status = await api(active, '/local/status');
      if (status.instance === instance && status.project === config.project) return active;
    }
    await delay(100);
  }
  throw new Error('Bridge failed to become ready. Inspect the project bridge.err log.');
}

async function launchUnlocked(request) {
  if (!['inspect', 'approve', 'delegate', 'report', 'status', 'pause', 'unpause', 'revoke', 'retry', 'resume', 'reply', 'cancel', 'logs', 'stop'].includes(request.operation)) {
    return { code: 'UNSUPPORTED_OPERATION', error: 'Only inspection reviews are available. Offer a review and wait for acceptance before delegating.' };
  }
  const config = await projectConfig(request.project, request.worker);
  const active = await readJson(path.join(stateRoot, 'active.json'));
  const bridgeRunning = active?.project === config.project && processAlive(active.pid);
  if (request.operation === 'inspect') return { project: config.project, fingerprint: config.fingerprint, approved: config.approved, worker: config.worker, previousWorker: config.saved?.worker, changedLaunchFiles: config.changes, launchFiles: config.files, bridgeRunning };
  if (request.operation === 'approve') {
    if (request.fingerprint !== config.fingerprint) return { code: 'APPROVAL_REQUIRED', error: 'Inspect and approve the current launch fingerprint' };
    await saveJson(path.join(config.directory, 'approval.json'), { project: config.project, worker: config.worker, files: config.files, fingerprint: config.fingerprint, approvedAt: new Date().toISOString() });
    if (bridgeRunning) {
      const status = await api(active, '/local/status');
      if (status.fingerprint === config.fingerprint && status.pickupMode === 'revoked') await api(active, '/local/action', { operation: 'unpause' });
    }
    return { project: config.project, approved: true };
  }
  if (!config.approved && !['report', 'status', 'logs', 'revoke', 'stop', 'cancel'].includes(request.operation)) return { code: 'APPROVAL_REQUIRED', error: 'Inspect the project and approve its current launch configuration', fingerprint: config.fingerprint };
  if (request.operation === 'delegate' && (typeof request.requestId !== 'string' || !request.requestId || typeof request.title !== 'string' || !request.title.trim())) throw new Error('A stable requestId and review title are required');
    if (request.operation === 'revoke') {
      await saveJson(path.join(config.directory, 'approval.json'), { ...(config.saved ?? {}), project: config.project, worker: config.worker, revoked: true });
    }
    const running = await ensureBridge(config);
    if (request.operation === 'delegate') {
      const result = await api(running, '/message:send', { message: { messageId: request.requestId, role: 'ROLE_USER', parts: [{ data: { operation: 'review', project: config.project, title: request.title, ...(request.instructions === undefined ? {} : { instructions: request.instructions }) } }] } });
      return { ...result, project: config.project, bridgeRunning: true };
    }
    if (request.operation === 'report') return api(running, `/tasks/${request.taskId}`);
    if (request.operation === 'status') return api(running, '/local/status');
    if (request.operation === 'logs') {
      let text = '';
      try { text = await readFile(path.join(config.directory, 'worker.log'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { project: config.project, log: path.join(config.directory, 'worker.log'), output: text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-12000) };
    }
    if (request.operation === 'cancel') return api(running, `/tasks/${request.taskId}:cancel`, {});
    if (['resume', 'reply'].includes(request.operation)) {
      const result = await api(running, '/message:send', { message: { messageId: request.requestId ?? randomUUID(), taskId: request.taskId, role: 'ROLE_USER', parts: [{ data: request.operation === 'resume' ? { operation: 'resume' } : { answer: request.answer } }] } });
      if (request.operation === 'resume') await api(running, '/local/action', { operation: 'retry' });
      return result;
    }
    return api(running, '/local/action', { operation: request.operation });
}

export async function launch(request) { return locked(() => launchUnlocked(request)); }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify(await launch(JSON.parse(input))));
  } catch (error) { console.log(JSON.stringify({ code: error.code ?? 'LAUNCHER_ERROR', error: error.message })); }
}
