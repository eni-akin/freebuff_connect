import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler, localhostHostValidation, localhostOriginValidation } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';

const reportSchema = z.object({
  summary: z.string().min(1),
  findings: z.array(z.object({ file: z.string(), line: z.number().int().positive().optional(), message: z.string() })),
  checks: z.array(z.string()),
  unverified: z.array(z.string()),
});

function createStore(db, project) {
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS confirmations (agent TEXT PRIMARY KEY, confirmed_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL,
      status TEXT NOT NULL,
      cancellation_requested INTEGER NOT NULL DEFAULT 0,
      result_json TEXT,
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
      cancellation_requested: Boolean(row.cancellation_requested),
      result: row.result_json ? JSON.parse(row.result_json) : null,
      history: db.prepare('SELECT status, at FROM task_events WHERE task_id = ? ORDER BY id').all(id),
      messages: db.prepare('SELECT agent, message, at FROM task_messages WHERE task_id = ? ORDER BY id').all(id),
      created_at: row.created_at, updated_at: row.updated_at,
    };
  };
  return {
    confirm(agent, projectPath) {
      if (projectPath !== project) throw new Error(`Project mismatch: expected ${project}`);
      db.prepare('INSERT INTO confirmations(agent, confirmed_at) VALUES (?, ?) ON CONFLICT(agent) DO UPDATE SET confirmed_at = excluded.confirmed_at').run(agent, now());
      return { project_path: project, confirmed: true };
    },
    submit(requestId, title, instructions) {
      confirmed('coordinator');
      return transaction(() => {
        const existing = db.prepare('SELECT * FROM tasks WHERE request_id = ?').get(requestId);
        if (existing) {
          if (existing.title !== title || existing.instructions !== instructions) throw new Error('Request ID already used for different task content');
          return task(existing.id);
        }
        const id = randomUUID();
        const at = now();
        db.prepare('INSERT INTO tasks(id, request_id, title, instructions, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, requestId, title, instructions, 'queued', at, at);
        db.prepare('INSERT INTO task_events(task_id, status, at) VALUES (?, ?, ?)').run(id, 'queued', at);
        return task(id);
      });
    },
    receive() {
      confirmed('worker');
      return transaction(() => {
        if (db.prepare("SELECT id FROM tasks WHERE status IN ('active', 'awaiting_clarification') LIMIT 1").get()) return null;
        const next = db.prepare("SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1").get();
        if (!next) return null;
        record(next.id, 'active');
        return task(next.id);
      });
    },
    complete(id, result) {
      confirmed('worker');
      return transaction(() => {
        const current = task(id);
        if (current.status === 'completed' && JSON.stringify(current.result) === JSON.stringify(result)) return current;
        if (current.status !== 'active' || current.cancellation_requested) throw new Error(`Task is ${current.status}${current.cancellation_requested ? ' with cancellation requested' : ''}, not completable`);
        db.prepare('UPDATE tasks SET result_json = ? WHERE id = ?').run(JSON.stringify(result), id);
        record(id, 'completed');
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
    resume(id) {
      confirmed('coordinator');
      return transaction(() => {
        const current = task(id);
        if (current.status !== 'interrupted' || current.cancellation_requested) throw new Error(`Task is ${current.status}${current.cancellation_requested ? ' with cancellation requested' : ''}, not resumable`);
        record(id, 'queued');
        return task(id);
      });
    },
  };
}

function toolResponse(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function registerTools(store) {
  const server = new McpServer({ name: 'freebuff-task-exchange', version: '0.1.0' });
  const register = (name, description, inputSchema, fn) => server.registerTool(name, { description, inputSchema }, async (args) => {
    try { return toolResponse(fn(args)); }
    catch (error) { return { content: [{ type: 'text', text: error.message }], isError: true }; }
  });
  register('confirm_project', 'Confirm the selected project path before exchanging work.', z.object({ agent: z.enum(['coordinator', 'worker']), project_path: z.string() }), ({ agent, project_path }) => store.confirm(agent, project_path));
  register('submit_task', 'Queue a task; reuse request_id to retry safely.', z.object({ request_id: z.string().min(1), title: z.string().min(1), instructions: z.string().min(1) }), ({ request_id, title, instructions }) => store.submit(request_id, title, instructions));
  register('receive_task', 'Claim the oldest queued task if no task is active.', z.object({}), () => store.receive());
  register('complete_task', 'Submit a structured report for the active task.', z.object({ task_id: z.string().uuid(), result: reportSchema }), ({ task_id, result }) => store.complete(task_id, result));
  register('get_task', 'Get status, history, and report for a task.', z.object({ task_id: z.string().uuid(), agent: z.enum(['coordinator', 'worker']).optional() }), ({ task_id, agent }) => store.get(task_id, agent));
  register('request_clarification', 'Ask the coordinator about the active task.', z.object({ task_id: z.string().uuid(), message: z.string().min(1) }), ({ task_id, message }) => store.clarify(task_id, message));
  register('reply_clarification', 'Answer the worker and return the task to active work.', z.object({ task_id: z.string().uuid(), message: z.string().min(1) }), ({ task_id, message }) => store.reply(task_id, message));
  register('request_cancellation', 'Cancel queued work or request cancellation of claimed work.', z.object({ task_id: z.string().uuid() }), ({ task_id }) => store.cancel(task_id));
  register('acknowledge_cancellation', 'Confirm that the worker stopped after a cancellation request.', z.object({ task_id: z.string().uuid() }), ({ task_id }) => store.acknowledgeCancellation(task_id));
  register('resume_task', 'Requeue an interrupted task explicitly.', z.object({ task_id: z.string().uuid() }), ({ task_id }) => store.resume(task_id));
  return server;
}

export async function startBridge({ project, db, port = 3999 }) {
  const canonicalProject = await realpath(project);
  const database = new DatabaseSync(db);
  let store;
  try { store = createStore(database, canonicalProject); }
  catch (error) { database.close(); throw error; }
  const handler = createMcpHandler(() => registerTools(store));
  const nodeHandler = toNodeHandler(handler);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const httpServer = createServer((req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (req.url !== '/mcp') { res.writeHead(404); res.end(); return; }
    void nodeHandler(req, res);
  });
  await new Promise((resolve, reject) => { httpServer.once('error', reject); httpServer.listen(port, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
    async close() {
      await new Promise((resolve, reject) => httpServer.close(error => error ? reject(error) : resolve()));
      await handler.close();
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
  startBridge({ project: value('--project'), db: value('--db'), port: process.argv.includes('--port') ? Number(value('--port')) : 3999 })
    .then(bridge => console.error(`MCP bridge listening at ${bridge.url}`))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
