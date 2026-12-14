import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { stateRoot, projectConfig, credentialFile, providerBlockFile, readJson, saveJson, processAlive, credentials, delay } from './launch-config.js';

async function locked(fn) {
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  const lock = path.join(stateRoot, 'launcher.lock');
  const ownerFile = path.join(lock, 'owner.json');
  let acquired = false;
  for (let i = 0; i < 200; i++) {
    try { await mkdir(lock); await saveJson(ownerFile, { pid: process.pid }); acquired = true; break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = await readJson(ownerFile);
      let abandoned = false;
      try { abandoned = !owner && Date.now() - (await stat(lock)).mtimeMs > 10000; }
      catch (missing) { if (missing.code === 'ENOENT') continue; throw missing; }
      if ((owner && !processAlive(owner.pid)) || abandoned) {
        const recovery = path.join(lock, 'recovery');
        try {
          await mkdir(recovery);
          const latest = await readJson(ownerFile);
          if ((latest && !processAlive(latest.pid)) || (!latest && abandoned)) await rm(lock, { recursive: true, force: true });
          else await rm(recovery, { recursive: true, force: true });
        } catch (recoveryError) { if (!['ENOENT', 'EEXIST'].includes(recoveryError.code)) throw recoveryError; }
        continue;
      }
      if (i === 199) throw new Error('Launcher is busy. Retry the same request ID.');
      await delay(100);
    }
  }
  if (!acquired) throw new Error('Launcher lock could not be acquired');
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

async function ensureBridge(config, executionMode, allowExistingConfiguration = false) {
  let active = await readJson(path.join(stateRoot, 'active.json'));
  if (active && processAlive(active.pid)) {
    const status = await api(active, '/local/status');
    if (status.instance !== active.instance || status.project !== active.project) throw new Error('Running bridge identity does not match the launcher');
    if (active.project === config.project && (status.fingerprint === config.fingerprint || allowExistingConfiguration) && (status.executionMode === executionMode || allowExistingConfiguration)) return active;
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
  await saveJson(boot, { project: config.project, directory: config.directory, worker: config.worker, fingerprint: config.fingerprint, port, idleMs, instance, executionMode });
  const label = 'local.freebuff-connect.' + createHash('sha256').update(stateRoot).digest('hex').slice(0, 16);
  const domain = `gui/${process.getuid()}`;
  try { execFileSync('/bin/launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' }); } catch {}
  const environment = { FREEBUFF_CONNECT_STATE: stateRoot, PATH: process.env.PATH };
  if (process.env.FREEBUFF_CONNECT_CREDENTIALS) environment.FREEBUFF_CONNECT_CREDENTIALS = process.env.FREEBUFF_CONNECT_CREDENTIALS;
  const service = {
    Label: label, ProgramArguments: [process.execPath, fileURLToPath(new URL('./managed-bridge.js', import.meta.url)), boot],
    EnvironmentVariables: environment, RunAtLoad: true, KeepAlive: false,
    StandardOutPath: path.join(config.directory, 'bridge.log'), StandardErrorPath: path.join(config.directory, 'bridge.err'),
  };
  const serviceFile = path.join(stateRoot, 'bridge.plist');
  await saveJson(serviceFile, service);
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', serviceFile]);
  execFileSync('/bin/launchctl', ['bootstrap', domain, serviceFile], { stdio: 'pipe' });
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

function shellQuote(value) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

function manualHandoff(config, running, taskId, kind = 'review') {
  const command = [config.worker.command, ...config.worker.args, '--cwd', config.project].map(shellQuote).join(' ');
  const taskPrompt = kind === 'review'
    ? 'Review only this task. Read its instructions and every path in review_input.changes, inspecting surrounding code as needed. Shell commands may inspect the project but must not affect the repository or edit files. Do not read or expose credentials. Submit complete_task for this ID with summary, findings with file locations, checks, unverified, and reviewed_files covering every changed path. '
    : 'Complete this assigned task using the objective and instructions returned by receive_task. You may investigate, edit files, run commands and tests, install dependencies, and use Git as needed for this task. Choose a separate worktree for independent work or the current checkout when the task concerns uncommitted changes. Preserve unrelated user work. Merge, deploy, publish, delete remote resources, or spend money only when the assignment explicitly authorizes that action. Call report_progress after meaningful partial work and before consequential external actions, then record their result. Record changes, checks, commits, pull requests, external actions, and anything unverified in the complete_task result. Before repeating an action after interruption, inspect local and external state. Do not read or expose credentials. '
  return {
    taskId, executionMode: 'manual', status: 'USER_ACTION_REQUIRED',
    terminalCommand: `(\nsource ${shellQuote(path.resolve(credentialFile()))}\nunset BRIDGE_COORDINATOR_TOKEN\nexport BRIDGE_WORKER_AUTHORIZATION="Bearer $BRIDGE_WORKER_TOKEN"\n${command}\n)`,
    prompt: `I am starting and supervising this ${kind === 'review' ? 'review' : 'task'}. Use the freebuff-connect MCP bridge at http://127.0.0.1:${running.port}/mcp. ` +
      `Confirm project_path ${JSON.stringify(config.project)} as worker. Call receive_task with task_id ${JSON.stringify(taskId)}. ` +
      taskPrompt +
      'Use request_clarification if needed. Check get_task for cancellation_requested and acknowledge_cancellation after stopping. ' +
      'After reporting or cancellation, end this turn. Ask me to initiate any subsequent task.',
    instructions: 'Run the terminal command yourself, review and submit the prompt in Freebuff, and remain present. Approve trusted MCP configuration if Freebuff asks. The bridge must already be configured in your Freebuff MCP settings.',
  };
}

async function launchUnlocked(request) {
  if (!['inspect', 'approve', 'delegate', 'report', 'status', 'pause', 'unpause', 'revoke', 'retry', 'resume', 'reply', 'cancel', 'logs', 'stop', 'handoff'].includes(request.operation)) {
    return { code: 'UNSUPPORTED_OPERATION', error: 'Use delegate with kind review or task for supported work.' };
  }
  if (['report', 'cancel', 'resume', 'reply', 'handoff'].includes(request.operation) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.taskId ?? '')) throw new Error('A valid taskId is required');
  const executionMode = request.executionMode ?? 'manual';
  if (!['manual', 'automatic'].includes(executionMode)) throw new Error('Invalid executionMode');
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
  if (!config.approved && !['report', 'status', 'logs', 'pause', 'revoke', 'stop', 'cancel'].includes(request.operation)) return { code: 'APPROVAL_REQUIRED', error: 'Inspect the project and approve its current launch configuration', fingerprint: config.fingerprint };
  const block = await readJson(providerBlockFile()) ?? await readJson(path.join(config.directory, 'provider-block.json'));
  if (block && executionMode === 'automatic' && ['delegate', 'retry', 'resume', 'unpause'].includes(request.operation)) return { code: 'PROVIDER_BLOCKED', error: block.reason };
  if (request.operation === 'delegate' && (typeof request.requestId !== 'string' || !request.requestId || typeof request.title !== 'string' || !request.title.trim())) throw new Error('A stable requestId and task title are required');
  if (request.operation === 'delegate' && !['review', 'task'].includes(request.kind ?? 'review')) throw new Error('Kind must be review or task');
  if (request.operation === 'delegate' && request.kind === 'task' && !request.instructions?.trim()) throw new Error('Task instructions are required');
  if (request.operation === 'revoke') {
    await saveJson(path.join(config.directory, 'approval.json'), { ...(config.saved ?? {}), project: config.project, worker: config.worker, revoked: true });
  }
  const running = await ensureBridge(config, executionMode, ['report', 'status', 'logs', 'pause', 'revoke', 'stop', 'cancel'].includes(request.operation));
  if (request.operation === 'delegate') {
    const kind = request.kind ?? 'review';
    const result = await api(running, '/message:send', { message: { messageId: request.requestId, role: 'ROLE_USER', parts: [{ data: { operation: kind, project: config.project, title: request.title, ...(request.instructions === undefined ? {} : { instructions: request.instructions }) } }] } });
    return { ...result, project: config.project, bridgeRunning: true, ...(executionMode === 'manual' ? { handoff: manualHandoff(config, running, result.task.id, kind) } : {}) };
  }
  if (request.operation === 'handoff') {
    const status = await api(running, '/local/status');
    if (status.executionMode !== 'manual') throw new Error('This bridge uses automatic execution');
    const task = await api(running, `/tasks/${request.taskId}`);
    return manualHandoff(config, running, request.taskId, task.metadata.kind);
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
    const result = await api(running, '/message:send', { message: { messageId: request.requestId ?? randomUUID(), taskId: request.taskId, role: 'ROLE_USER', parts: [{ data: request.operation === 'resume' ? { operation: 'resume', reconciliation: request.reconciliation } : { answer: request.answer } }] } });
    if (request.operation === 'resume') await api(running, '/local/action', { operation: 'retry' });
    return { ...result, ...(executionMode === 'manual' ? { handoff: manualHandoff(config, running, request.taskId, result.task.metadata.kind) } : {}) };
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
