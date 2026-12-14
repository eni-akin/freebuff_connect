import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler, localhostHostValidation, localhostOriginValidation } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import { createA2aHandler } from './a2a.js';

const reportSchema = z.object({
  summary: z.string().min(1),
  findings: z.array(z.object({ file: z.string().min(1), line: z.number().int().positive().optional(), message: z.string().min(1) })),
  checks: z.array(z.string().min(1)),
  unverified: z.array(z.string().min(1)),
  reviewed_files: z.array(z.string().min(1)).optional(),
  changed_files: z.array(z.string().min(1)).optional(),
  commits: z.array(z.string().min(1)).optional(),
  pull_requests: z.array(z.string().url()).optional(),
  artifacts: z.array(z.string().min(1)).optional(),
  external_actions: z.array(z.string().min(1)).optional(),
});

function reviewSnapshot(project) {
  const index = new Map();
  const indexed = execFileSync('git', ['-C', project, 'ls-files', '--stage', '-z'], {
    encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  for (const entry of indexed.split('\0')) {
    if (!entry) continue;
    const match = /^(\d+) ([0-9a-f]+) (\d)\t(.+)$/s.exec(entry);
    if (match) index.set(match[4], [...(index.get(match[4]) ?? []), { mode: match[1], oid: match[2], stage: Number(match[3]) }]);
  }
  const raw = execFileSync('git', ['-C', project, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  const parts = raw.split('\0');
  const changes = [];
  for (let i = 0; i < parts.length && parts[i]; i++) {
    const record = parts[i];
    const status = record.slice(0, 2);
    const relativePath = record.slice(3);
    const originalPath = /[RC]/.test(status) ? parts[++i] : undefined;
    const absolutePath = path.resolve(project, relativePath);
    if (!absolutePath.startsWith(project + path.sep)) throw new Error(`Invalid Git path: ${relativePath}`);
    let sha256 = null;
    try {
      const stat = lstatSync(absolutePath);
      const content = stat.isSymbolicLink() ? Buffer.from(readlinkSync(absolutePath))
        : stat.isDirectory() ? Buffer.from(reviewSnapshot(absolutePath).fingerprint)
          : readFileSync(absolutePath);
      sha256 = createHash('sha256').update(content).digest('hex');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    changes.push({ status, path: relativePath, ...(originalPath ? { original_path: originalPath } : {}), sha256,
      index_entries: index.get(relativePath) ?? [] });
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  return { changes, fingerprint: createHash('sha256').update(JSON.stringify(changes)).digest('hex') };
}

function createStore(db, project) {
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS confirmations (agent TEXT PRIMARY KEY, confirmed_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'task',
      review_input_json TEXT,
      status TEXT NOT NULL,
      cancellation_requested INTEGER NOT NULL DEFAULT 0,
      result_json TEXT,
      progress_json TEXT,
      progress_history_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      message TEXT NOT NULL,
      at TEXT NOT NULL
    );`);
  if (!db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'cancellation_requested')) {
    db.exec('ALTER TABLE tasks ADD COLUMN cancellation_requested INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'kind')) {
    db.exec("ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'task'");
  }
  if (!db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'review_input_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN review_input_json TEXT');
  }
  if (!db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'progress_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN progress_json TEXT');
  }
  if (!db.prepare('PRAGMA table_info(tasks)').all().some(column => column.name === 'progress_history_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN progress_history_json TEXT');
  }
  const bound = db.prepare("SELECT value FROM metadata WHERE key = 'project'").get();
  if (bound && bound.value !== project) throw new Error(`Database is bound to ${bound.value}`);
  if (!bound) db.prepare("INSERT INTO metadata(key, value) VALUES ('project', ?)").run(project);
  const now = () => new Date().toISOString();
  const record = (id, status) => {
    const at = now();
    db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, at, id);
    db.prepare('INSERT INTO task_events(task_id, status, at) VALUES (?, ?, ?)').run(id, status, at);
  };
  for (const row of db.prepare("SELECT id FROM tasks WHERE status IN ('active', 'awaiting_clarification')").all()) record(row.id, 'interrupted');
  const confirmed = (agent) => {
    if (!db.prepare('SELECT agent FROM confirmations WHERE agent = ?').get(agent)) throw new Error(`${agent} must confirm the project first`);
  };
  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const task = (id) => {
    const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    if (!row) throw new Error('Unknown task');
    return {
      id: row.id, request_id: row.request_id, title: row.title,
      instructions: row.instructions, status: row.status,
      kind: row.kind, review_input: row.review_input_json ? JSON.parse(row.review_input_json) : null,
      cancellation_requested: Boolean(row.cancellation_requested),
      result: row.result_json ? JSON.parse(row.result_json) : null,
      progress: row.progress_json ? JSON.parse(row.progress_json) : null,
      progress_history: row.progress_history_json ? JSON.parse(row.progress_history_json) : [],
      history: db.prepare('SELECT status, at FROM task_events WHERE task_id = ? ORDER BY id').all(id),
      messages: db.prepare('SELECT agent, message, at FROM task_messages WHERE task_id = ? ORDER BY id').all(id),
      created_at: row.created_at, updated_at: row.updated_at,
    };
  };
  return {
    list() { return db.prepare('SELECT id FROM tasks ORDER BY created_at, rowid').all().map(row => task(row.id)); },
    pickupMode() { return db.prepare("SELECT value FROM metadata WHERE key = 'pickup_mode'").get()?.value ?? 'enabled'; },
    applyApproval(approvedAt) {
      if (db.prepare("SELECT value FROM metadata WHERE key = 'applied_approval'").get()?.value !== approvedAt) {
        if (this.pickupMode() === 'revoked') this.setPickupMode('enabled');
        db.prepare("INSERT INTO metadata(key,value) VALUES ('applied_approval',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(approvedAt);
      }
    },
    setPickupMode(mode) {
      if (!['enabled', 'paused', 'revoked'].includes(mode)) throw new Error('Invalid pickup mode');
      db.prepare("INSERT INTO metadata(key,value) VALUES ('pickup_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mode);
      if (mode === 'revoked') {
        for (const current of this.list()) {
          if (['queued', 'active', 'awaiting_clarification', 'interrupted'].includes(current.status)) this.cancel(current.id);
        }
      }
      return mode;
    },
    interrupt() {
      for (const row of db.prepare("SELECT id FROM tasks WHERE status IN ('active','awaiting_clarification')").all()) record(row.id, 'interrupted');
    },
    confirm(agent, projectPath) {
      if (projectPath !== project) throw new Error(`Project mismatch: expected ${project}`);
      db.prepare('INSERT INTO confirmations(agent, confirmed_at) VALUES (?, ?) ON CONFLICT(agent) DO UPDATE SET confirmed_at = excluded.confirmed_at').run(agent, now());
      return { project_path: project, confirmed: true };
    },
    submit(requestId, title, instructions, kind = 'task') {
      confirmed('coordinator');
      if (this.pickupMode() === 'revoked') throw new Error('Project approval revoked');
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM tasks WHERE request_id = ?').get(requestId);
        if (existing) {
          if (existing.title !== title || existing.instructions !== instructions || existing.kind !== kind) throw new Error('Request ID already used for different task content');
          return task(existing.id);
        }
        const id = randomUUID();
        const at = now();
        db.prepare('INSERT INTO tasks(id, request_id, title, instructions, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, requestId, title, instructions, kind, 'queued', at, at);
        db.prepare('INSERT INTO task_events(task_id, status, at) VALUES (?, ?, ?)').run(id, 'queued', at);
        return task(id);
      });
    },
    receive(taskId) {
      confirmed('worker');
      return transaction(() => {
        const active = db.prepare("SELECT id FROM tasks WHERE status IN ('active', 'awaiting_clarification') LIMIT 1").get();
        if (active) {
          if (taskId && active.id !== taskId) throw new Error('Another task is active');
          return task(active.id);
        }
        if (this.pickupMode() !== 'enabled') return null;
        const next = taskId
          ? db.prepare("SELECT id FROM tasks WHERE id = ? AND status = 'queued'").get(taskId)
          : db.prepare("SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1").get();
        if (!next) return null;
        const current = task(next.id);
        if (current.kind === 'review') {
          const snapshot = { ...reviewSnapshot(project), captured_at: now() };
          db.prepare('UPDATE tasks SET review_input_json = ? WHERE id = ?').run(JSON.stringify(snapshot), next.id);
        }
        record(next.id, 'active');
        return task(next.id);
      });
    },
    complete(id, result) {
      confirmed('worker');
      return transaction(() => {
        const current = task(id);
        if (current.status === 'completed') {
          const saved = { ...current.result };
          delete saved.reviewed_input;
          if (JSON.stringify(saved) === JSON.stringify(result)) return current;
        }
        if (current.status !== 'active' || current.cancellation_requested) throw new Error(`Task is ${current.status}${current.cancellation_requested ? ' with cancellation requested' : ''}, not completable`);
        if (current.kind === 'review') {
          const expected = current.review_input.changes.map(change => change.path);
          const reviewed = new Set(result.reviewed_files ?? []);
          const missing = expected.filter(file => !reviewed.has(file));
          if (missing.length) throw new Error(`Review must account for changed files: ${missing.join(', ')}`);
          const completion = reviewSnapshot(project);
          result = { ...result, reviewed_input: {
            ...current.review_input,
            completion_fingerprint: completion.fingerprint,
            changed_during_review: completion.fingerprint !== current.review_input.fingerprint,
          } };
        }
        db.prepare('UPDATE tasks SET result_json = ? WHERE id = ?').run(JSON.stringify(result), id);
        record(id, 'completed');
        return task(id);
      });
    },
    progress(id, update) {
      confirmed('worker');
      return transaction(() => {
        const current = task(id);
        if (current.status !== 'active' && current.status !== 'awaiting_clarification') throw new Error(`Task is ${current.status}, not available for progress`);
        const at = now();
        const history = [...current.progress_history, { ...update, at }];
        db.prepare('UPDATE tasks SET progress_json = ?, progress_history_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(update), JSON.stringify(history), at, id);
        return task(id);
      });
    },
    get(id, agent = 'coordinator') { confirmed(agent); return task(id); },
    clarify(id, message) {
      confirmed('worker');
      return transaction(() => {
        const current = task(id);
        if (current.status !== 'active' || current.cancellation_requested) throw new Error(`Task is ${current.status}, not available for clarification`);
        db.prepare('INSERT INTO task_messages(task_id, agent, message, at) VALUES (?, ?, ?, ?)').run(id, 'worker', message, now());
        record(id, 'awaiting_clarification');
        return task(id);
      });
    },
    reply(id, message) {
      confirmed('coordinator');
      return transaction(() => {
        const current = task(id);
        if (current.status !== 'awaiting_clarification' || current.cancellation_requested) throw new Error(`Task is ${current.status}, not awaiting clarification`);
        db.prepare('INSERT INTO task_messages(task_id, agent, message, at) VALUES (?, ?, ?, ?)').run(id, 'coordinator', message, now());
        record(id, 'active');
        return task(id);
      });
    },
    cancel(id) {
      confirmed('coordinator');
      return transaction(() => {
        const current = task(id);
        if (current.status === 'cancelled' || current.cancellation_requested) return current;
        if (current.status === 'queued') {
          record(id, 'cancelled');
        } else if (['active', 'awaiting_clarification', 'interrupted'].includes(current.status)) {
          const at = now();
          db.prepare('UPDATE tasks SET cancellation_requested = 1, updated_at = ? WHERE id = ?').run(at, id);
          db.prepare('INSERT INTO task_events(task_id, status, at) VALUES (?, ?, ?)').run(id, 'cancellation_requested', at);
        } else {
          throw new Error(`Task is ${current.status}, not cancellable`);
        }
        return task(id);
      });
    },
    acknowledgeCancellation(id) {
      confirmed('worker');
      return transaction(() => {
        const current = task(id);
        if (current.status === 'cancelled') return current;
        if (!current.cancellation_requested || !['active', 'awaiting_clarification', 'interrupted'].includes(current.status)) throw new Error('No pending cancellation for this task');
        db.prepare('UPDATE tasks SET cancellation_requested = 0 WHERE id = ?').run(id);
        record(id, 'cancelled');
        return task(id);
      });
    },
    resume(id, reconciliation) {
      confirmed('coordinator');
      return transaction(() => {
        const current = task(id);
        if (current.status !== 'interrupted' || current.cancellation_requested) throw new Error(`Task is ${current.status}${current.cancellation_requested ? ' with cancellation requested' : ''}, not resumable`);
        if (current.kind === 'task' && current.progress_history.some(update => update.completed_actions.length) && !reconciliation?.trim()) throw new Error('Task resume requires a reconciliation of local and external state');
        if (reconciliation) db.prepare('INSERT INTO task_messages(task_id, agent, message, at) VALUES (?, ?, ?, ?)').run(id, 'coordinator', reconciliation, now());
        record(id, 'queued');
        return task(id);
      });
    },
  };
}

function toolResponse(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function registerTools(store, roleContext, beforeReceive = async () => {}) {
  const server = new McpServer({ name: 'freebuff-task-exchange', version: '0.1.0' });
  const register = (name, role, description, inputSchema, fn) => server.registerTool(name, { description, inputSchema }, async (args) => {
    try {
      if (role !== 'either' && roleContext.getStore() !== role) throw new Error(`This tool requires the ${role} role`);
      return toolResponse(await fn(args));
    }
    catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
  });
  register('confirm_project', 'either', 'Confirm the selected project path before exchanging work.', z.object({ agent: z.enum(['coordinator', 'worker']), project_path: z.string() }), ({ agent, project_path }) => {
    if (agent !== roleContext.getStore()) throw new Error('Agent role does not match the connection credential');
    return store.confirm(agent, project_path);
  });
  register('submit_task', 'coordinator', 'Queue a task; reuse request_id to retry safely.', z.object({ request_id: z.string().min(1), title: z.string().min(1), instructions: z.string().min(1) }), ({ request_id, title, instructions }) => store.submit(request_id, title, instructions));
  register('submit_review', 'coordinator', 'Queue a read-only Git worktree review. The worker must inspect every changed file. Shell commands may inspect the project but must not affect the repository or edit files. The bridge records changed files when claimed and checks them again on completion.', z.object({ request_id: z.string().min(1), title: z.string().min(1), instructions: z.string().min(1) }), ({ request_id, title, instructions }) => store.submit(request_id, title, instructions, 'review'));
  register('receive_task', 'worker', 'Claim or recover a specific task using task_id. Manual startup requires the task ID selected by the user. Older standalone bridges also support claiming the oldest queued task.', z.object({ task_id: z.string().uuid().optional() }), async ({ task_id }) => { await beforeReceive(task_id); return store.receive(task_id); });
  register('complete_task', 'worker', 'Submit a structured report for the active task. For reviews, include reviewed_files for every path in review_input; the bridge adds the initial snapshot and change-during-review flag.', z.object({ task_id: z.string().uuid(), result: reportSchema }), ({ task_id, result }) => store.complete(task_id, result));
  register('report_progress', 'worker', 'Save the current task progress, including completed external actions and partial work, for recovery or cancellation.', z.object({ task_id: z.string().uuid(), summary: z.string().min(1), completed_actions: z.array(z.string().min(1)), remaining: z.array(z.string().min(1)) }), ({ task_id, ...update }) => store.progress(task_id, update));
  register('get_task', 'either', 'Get status, history, and report for a task.', z.object({ task_id: z.string().uuid(), agent: z.enum(['coordinator', 'worker']).optional() }), ({ task_id, agent }) => {
    if (agent && agent !== roleContext.getStore()) throw new Error('Agent role does not match the connection credential');
    return store.get(task_id, roleContext.getStore());
  });
  register('request_clarification', 'worker', 'Ask the coordinator about the active task.', z.object({ task_id: z.string().uuid(), message: z.string().min(1) }), ({ task_id, message }) => store.clarify(task_id, message));
  register('reply_clarification', 'coordinator', 'Answer the worker and return the task to active work.', z.object({ task_id: z.string().uuid(), message: z.string().min(1) }), ({ task_id, message }) => store.reply(task_id, message));
  register('request_cancellation', 'coordinator', 'Cancel queued work or request cancellation of claimed work.', z.object({ task_id: z.string().uuid() }), ({ task_id }) => store.cancel(task_id));
  register('acknowledge_cancellation', 'worker', 'Confirm that the worker stopped after a cancellation request.', z.object({ task_id: z.string().uuid() }), ({ task_id }) => store.acknowledgeCancellation(task_id));
  register('resume_task', 'coordinator', 'Requeue an interrupted task after reconciling local and external state.', z.object({ task_id: z.string().uuid(), reconciliation: z.string().optional() }), ({ task_id, reconciliation }) => store.resume(task_id, reconciliation));
  return server;
}

export async function startBridge({ project, db, port = 3999, roleTokens, manage }) {
  if (!roleTokens?.coordinator || !roleTokens?.worker || roleTokens.coordinator === roleTokens.worker) {
    throw new Error('Distinct coordinator and worker credentials are required');
  }
  const canonicalProject = await realpath(project);
  const database = new DatabaseSync(db);
  let store;
  try { store = createStore(database, canonicalProject); }
  catch (error) { database.close(); throw error; }
  const roleContext = new AsyncLocalStorage();
  const handler = createMcpHandler(() => registerTools(store, roleContext, async taskId => { await lifecycle?.authorizePickup(taskId); }));
  const nodeHandler = toNodeHandler(handler);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  let a2aHandler;
  let lifecycle;
  const httpServer = createServer((req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    const isCard = req.method === 'GET' && req.url === '/.well-known/agent-card.json';
    const isMcp = req.url === '/mcp';
    const isLocal = Boolean(lifecycle) && ['/local/status', '/local/action'].includes(req.url);
    if (!isCard && !isMcp && !isLocal && !/^\/tasks\/|^\/message:send$/.test(req.url ?? '')) { res.writeHead(404); res.end(); return; }
    const supplied = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const matches = (expected) => {
      if (!supplied) return false;
      const actualBytes = Buffer.from(supplied);
      const expectedBytes = Buffer.from(expected);
      return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
    };
    const role = matches(roleTokens.coordinator) ? 'coordinator' : matches(roleTokens.worker) ? 'worker' : null;
    lifecycle?.touch();
    if (isLocal) {
      if (role !== 'coordinator') { res.writeHead(401); res.end('Unauthorized'); return; }
      void (async () => {
        try {
          let result;
          if (req.method === 'GET' && req.url === '/local/status') result = lifecycle.status();
          else if (req.method === 'POST' && req.url === '/local/action') {
            let body = '';
            for await (const chunk of req) { body += chunk; if (body.length > 65536) throw new Error('Request too large'); }
            result = await lifecycle.action(JSON.parse(body));
          } else throw new Error('Unsupported local operation');
          res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result));
        } catch (error) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: error.message })); }
      })();
      return;
    }
    if (isCard) { void a2aHandler(req, res); return; }
    if (!isMcp) {
      if (role !== 'coordinator') { res.writeHead(401); res.end('Unauthorized'); return; }
      void a2aHandler(req, res);
      return;
    }
    if (!role) { res.writeHead(401); res.end('Unauthorized'); return; }
    roleContext.run(role, () => { void nodeHandler(req, res); });
  });
  await new Promise((resolve, reject) => { httpServer.once('error', reject); httpServer.listen(port, '127.0.0.1', resolve); });
  a2aHandler = createA2aHandler(store, canonicalProject, `http://127.0.0.1:${httpServer.address().port}`, () => lifecycle?.wake());
  lifecycle = manage?.(store);
  return {
    url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
    async close() {
      await handler.close();
      await new Promise((resolve, reject) => {
        httpServer.close(error => error ? reject(error) : resolve());
        httpServer.closeIdleConnections();
      });
      database.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = (flag) => process.argv[process.argv.indexOf(flag) + 1];
  if (!process.argv.includes('--project') || !process.argv.includes('--db')) {
    console.error('Usage: node src/server.js --project /absolute/project --db /absolute/tasks.sqlite [--port 3999]');
    process.exit(2);
  }
  startBridge({ project: value('--project'), db: value('--db'), port: process.argv.includes('--port') ? Number(value('--port')) : 3999,
    roleTokens: { coordinator: process.env.BRIDGE_COORDINATOR_TOKEN, worker: process.env.BRIDGE_WORKER_TOKEN } })
    .then(bridge => console.error(`MCP bridge listening at ${bridge.url}`))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
