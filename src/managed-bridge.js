import { spawn } from 'node:child_process';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startBridge } from './server.js';
import { credentials, projectConfig, providerBlockFile, readJson, saveJson, stateRoot } from './launch-config.js';

const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const manual = config.executionMode === 'manual';
const tokens = await credentials();
const approval = await projectConfig(config.project);
const log = path.join(config.directory, 'worker.log');
let bridge;
let worker;
let workerError = null;
let failures = 0;
let attempted = false;
let lastActivity = Date.now();
let tickRunning = false;
let closing = false;
let timer;
let executionEnabled = false;
const blockFile = path.join(config.directory, 'provider-block.json');
let providerBlock = await readJson(providerBlockFile()) ?? await readJson(blockFile);
if (providerBlock) { workerError = providerBlock.reason; failures = 2; }

async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  await stopWorker();
  await bridge.close();
  process.exit(0);
}

async function stopWorker() {
  if (!worker) return;
  const running = worker;
  await new Promise(resolve => {
    running.once('close', resolve);
    running.kill('SIGTERM');
  });
}

function prompt() {
  return `Use ONLY the freebuff-connect MCP bridge at http://127.0.0.1:${config.port}/mcp. ` +
    `Confirm project_path ${JSON.stringify(config.project)} as worker. Call receive_task. ` +
    'Follow the received task kind and instructions. For a review, inspect every path in review_input.changes, use inspection-only commands, and do not edit files. For a general task, carry out its objective using needed edits, commands, tests, and Git operations. Merge, deploy, publish, delete remote resources, or spend money only if explicitly authorized in the task. Do not read or expose credentials. ' +
    'For general tasks, call report_progress after meaningful partial work and before consequential external actions, then record their result. Submit complete_task with summary, findings, checks, and unverified. For reviews, include reviewed_files for every changed path. For general tasks, include relevant changed_files, commits, pull_requests, artifacts, and external_actions. ' +
    'Use request_clarification when needed. Check get_task for cancellation_requested and acknowledge_cancellation after stopping. ' +
    'After completing a task, call receive_task again. If null, end the turn. Do not use another bridge or project.';
}

function launchWorker(store) {
  attempted = true;
  const environment = { ...process.env, BRIDGE_MCP_URL: `http://127.0.0.1:${config.port}/mcp`, BRIDGE_WORKER_TOKEN: tokens.BRIDGE_WORKER_TOKEN, BRIDGE_WORKER_AUTHORIZATION: `Bearer ${tokens.BRIDGE_WORKER_TOKEN}` };
  delete environment.BRIDGE_COORDINATOR_TOKEN;
  const child = spawn('/usr/bin/python3', [fileURLToPath(new URL('./worker-terminal.py', import.meta.url))], {
    cwd: config.project, stdio: ['pipe', 'pipe', 'pipe'],
    env: environment,
  });
  worker = child;
  const started = Date.now();
  child.startedAt = started;
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ command: [config.worker.command, ...config.worker.args, '--cwd', config.project, '--trust-agents'], project: config.project, prompt: prompt() }) + '\n');
  let recentOutput = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    // Preserve terminal output for on-demand observation without echoing it to Codex.
    void appendFile(log, chunk, { mode: 0o600 }).catch(() => {});
    recentOutput = (recentOutput + chunk.toString('utf8')).slice(-32768);
    const plain = recentOutput.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    if (!providerBlock && /refused and recorded as strike|free mode[\s\S]*another program|5 strikes suspend/i.test(plain)) {
      const reason = 'Freebuff refused programmatic execution. Automatic retries are blocked. Configure a provider-supported worker mode before continuing.';
      providerBlock = { fingerprint: config.fingerprint, reason, observedAt: new Date().toISOString() };
      workerError = reason;
      failures = 2;
      void Promise.all([saveJson(blockFile, providerBlock), saveJson(providerBlockFile(), providerBlock)]).then(() => stopWorker()).catch(error => { workerError = error.message; });
    }
  });
  child.on('error', error => { workerError = error.message; });
  child.on('close', () => {
    worker = null;
    if (providerBlock) {
      if (!closing) store.interrupt();
      workerError = providerBlock.reason; failures = 2; return;
    }
    if (!closing && store.list().some(task => ['active', 'awaiting_clarification'].includes(task.status))) {
      store.interrupt();
      workerError = 'Worker stopped after claiming work. Explicit resume is required.';
      failures = 2;
    } else if (!closing && store.list().some(task => task.status === 'queued')) {
      workerError = 'Worker exited before claiming queued work. Startup will be retried once; use retry after two failures.';
    }
  });
}

await mkdir(config.directory, { recursive: true, mode: 0o700 });
bridge = await startBridge({ project: config.project, db: path.join(config.directory, 'tasks.sqlite'), port: config.port,
  roleTokens: { coordinator: tokens.BRIDGE_COORDINATOR_TOKEN, worker: tokens.BRIDGE_WORKER_TOKEN },
  manage(store) {
    store.confirm('coordinator', config.project);
    if (approval.saved?.revoked) store.setPickupMode('revoked');
    else if (approval.saved?.approvedAt) store.applyApproval(approval.saved.approvedAt);
    timer = setInterval(() => { void tick(store).catch(error => { workerError = error.message; }); }, 500);
    let lastStates = new Map();
    let lastCancellations = new Map();
    async function tick() {
      if (tickRunning || closing) return;
      tickRunning = true;
      try {
        const tasks = store.list();
        const unfinished = tasks.some(task => ['queued', 'active', 'awaiting_clarification', 'interrupted'].includes(task.status));
        const active = tasks.some(task => ['active', 'awaiting_clarification'].includes(task.status));
        if (worker && (!unfinished || (!active && store.pickupMode() !== 'enabled'))) { await stopWorker(); failures = 0; attempted = false; }
        if (worker && tasks.some(task => task.status === 'active' && lastStates.get(task.id) === 'awaiting_clarification')) worker.stdin.write(prompt() + '\n');
        if (worker) {
          for (const task of tasks) if (task.cancellation_requested && !lastCancellations.get(task.id)) {
            worker.stdin.write(`Check get_task for task ${task.id}. Cancellation was requested. Stop work and call acknowledge_cancellation for this task, then end the turn.\n`);
          }
        }
        lastStates = new Map(tasks.map(task => [task.id, task.status]));
        lastCancellations = new Map(tasks.map(task => [task.id, task.cancellation_requested]));
        if (!manual && executionEnabled && !providerBlock && !worker && store.pickupMode() === 'enabled' && tasks.some(task => task.status === 'queued') && !tasks.some(task => task.status === 'interrupted') && failures < 2) {
          if (attempted) failures++;
          if (failures < 2) {
            const current = await projectConfig(config.project);
            if (!current.approved || current.fingerprint !== config.fingerprint) throw new Error('Launch configuration changed. Inspect, approve, and restart before retrying.');
            launchWorker(store);
          }
        }
        if (worker && !active && Date.now() - worker.startedAt > 120000 && tasks.some(task => task.status === 'queued')) {
          workerError = 'Worker did not claim queued work within two minutes.';
          await stopWorker();
        }
        if (unfinished || worker) lastActivity = Date.now();
        else if (Date.now() - lastActivity >= config.idleMs) await shutdown();
      } finally { tickRunning = false; }
    }
    return {
      async authorizePickup(taskId) {
        if (manual && !taskId) throw new Error('Manual tasks require the task_id selected by the user');
        if (store.list().some(task => ['active', 'awaiting_clarification'].includes(task.status))) return;
        const current = await projectConfig(config.project);
        if (!current.approved || current.fingerprint !== config.fingerprint) {
          if (current.saved?.revoked) store.setPickupMode('revoked');
          throw new Error('Launch approval changed. Inspect and approve before claiming new work.');
        }
      },
      wake() { if (!manual) executionEnabled = true; },
      touch() { lastActivity = Date.now(); },
      status() { return { project: config.project, fingerprint: config.fingerprint, executionMode: manual ? 'manual' : 'automatic', pid: process.pid, instance: config.instance, pickupMode: store.pickupMode(), workerRunning: Boolean(worker), workerError, providerBlock, launchFailures: failures, tasks: store.list(), log }; },
      async action(request) {
        if (request.operation === 'pause') store.setPickupMode('paused');
        else if (request.operation === 'unpause') { store.setPickupMode('enabled'); executionEnabled = true; }
        else if (request.operation === 'revoke') store.setPickupMode('revoked');
        else if (request.operation === 'retry') {
          if (providerBlock && !manual) throw new Error(providerBlock.reason);
          if (store.list().some(task => task.status === 'interrupted')) throw new Error('Explicit resume is required for interrupted work');
          failures = 0; attempted = false; workerError = null; executionEnabled = true;
        } else if (request.operation === 'stop') {
          if (store.list().some(task => ['queued', 'active', 'awaiting_clarification', 'interrupted'].includes(task.status))) throw new Error('Project has unfinished work');
          setTimeout(() => void shutdown(), 50);
        } else throw new Error('Unsupported local action');
        return this.status();
      },
    };
  },
});
await saveJson(path.join(stateRoot, 'active.json'), { project: config.project, directory: config.directory, pid: process.pid, port: config.port, instance: config.instance });
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
