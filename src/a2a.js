import path from 'node:path';

const mediaType = 'application/a2a+json';

function respond(res, status, body) {
  res.writeHead(status, { 'Content-Type': mediaType });
  res.end(JSON.stringify(body));
}

function failure(res, code, detail, reason) {
  const statuses = { 400: 'INVALID_ARGUMENT', 404: 'NOT_FOUND', 409: 'ALREADY_EXISTS', 413: 'RESOURCE_EXHAUSTED', 415: 'INVALID_ARGUMENT' };
  const error = { code, status: statuses[code], message: detail };
  if (reason) error.details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'a2a-protocol.org' }];
  respond(res, code, { error });
}

function message(text, taskId, messageId, role = 'ROLE_AGENT') {
  return { messageId, taskId, contextId: taskId, role, parts: [{ text }] };
}

function asA2aTask(task) {
  const states = {
    queued: 'TASK_STATE_SUBMITTED', active: 'TASK_STATE_WORKING',
    awaiting_clarification: 'TASK_STATE_INPUT_REQUIRED', interrupted: 'TASK_STATE_INPUT_REQUIRED',
    completed: 'TASK_STATE_COMPLETED', cancelled: 'TASK_STATE_CANCELED',
  };
  const question = [...task.messages].reverse().find(entry => entry.agent === 'worker');
  const statusText = task.cancellation_requested ? 'Cancellation requested; waiting for Freebuff to acknowledge.'
    : task.status === 'awaiting_clarification' ? question?.message
    : task.status === 'interrupted' ? 'Task interrupted. Check completed actions before sending a resume request.' : undefined;
  const status = { state: states[task.status], timestamp: task.updated_at };
  if (statusText) status.message = message(statusText, task.id, `${task.id}-status-${task.updated_at}`);
  const history = task.messages.map((entry, index) => message(entry.message, task.id, `${task.id}-message-${index + 1}`, entry.agent === 'worker' ? 'ROLE_AGENT' : 'ROLE_USER'));
  const result = { id: task.id, contextId: task.id, status, history,
    metadata: { kind: task.kind, cancellationRequested: task.cancellation_requested, bridgeHistory: task.history, progress: task.progress, progressHistory: task.progress_history } };
  if (task.result) result.artifacts = [{ artifactId: task.kind === 'review' ? 'review-report' : 'task-result', name: task.kind === 'review' ? 'Review report' : 'Task result', parts: [
    { text: task.result.summary }, { data: task.result, metadata: { mediaType: 'application/json' } },
  ] }];
  return result;
}

function requestData(body) {
  const input = body?.message;
  if (input?.role !== 'ROLE_USER' || typeof input.messageId !== 'string' || !input.messageId || !Array.isArray(input.parts)) {
    throw new Error('A user message with messageId and parts is required');
  }
  const data = input.parts.find(part => part && typeof part.data === 'object' && part.data !== null)?.data;
  return { input, data };
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1024 * 1024) throw new Error('Request is too large');
  }
  return JSON.parse(raw);
}

export function createA2aHandler(store, project, baseUrl, onSubmission = () => {}) {
  const card = {
    name: 'Freebuff Connect', description: 'Review changes or carry out an assigned task in the selected local project.',
    supportedInterfaces: [{ url: baseUrl, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }],
    version: '1.0.0', capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: { coordinatorBearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ coordinatorBearer: [] }],
    defaultInputModes: ['application/json'], defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      { id: 'review', name: 'Review uncommitted changes', description: 'Inspect every changed and untracked file in the selected Git project.', tags: ['review', 'git'] },
      { id: 'task', name: 'Complete an assigned task', description: 'Carry out the objective and return the result and relevant evidence.', tags: ['task', 'git'] },
    ],
  };
  return async (req, res) => {
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') return respond(res, 200, card);
    if (req.headers['a2a-version'] !== '1.0') return failure(res, 400, 'A2A-Version 1.0 is required', 'VERSION_NOT_SUPPORTED');
    try {
      if (req.method === 'POST' && req.url === '/message:send') {
        if (!req.headers['content-type']?.startsWith(mediaType)) return failure(res, 415, `Content-Type ${mediaType} is required`);
        const { input, data } = requestData(await readJson(req));
        let task;
        if (input.taskId) {
          if (input.contextId && input.contextId !== input.taskId) throw new Error('Context ID does not match the task');
          const current = store.get(input.taskId);
          if (current.status === 'awaiting_clarification' && typeof data?.answer === 'string' && data.answer.trim()) task = store.reply(input.taskId, data.answer);
          else if (current.status === 'interrupted' && data?.operation === 'resume') task = store.resume(input.taskId, data.reconciliation);
          else throw new Error('Task does not accept this message');
        } else {
          if (!['review', 'task'].includes(data?.operation)) throw new Error('Unsupported operation');
          if (typeof data.project !== 'string' || path.resolve(data.project) !== project) throw new Error('Project mismatch');
          if (typeof data.title !== 'string' || !data.title.trim()) throw new Error('Task title is required');
          if (data.instructions !== undefined && typeof data.instructions !== 'string') throw new Error('Instructions must be text');
          if (data.operation === 'task' && !data.instructions?.trim()) throw new Error('Task instructions are required');
          store.confirm('coordinator', project);
          task = store.submit(`a2a:${input.messageId}`, data.title, data.instructions?.trim() || 'Review all uncommitted changes and untracked files.', data.operation);
        }
        onSubmission(task);
        return respond(res, 200, { task: asA2aTask(task) });
      }
      const match = /^\/tasks\/([0-9a-f-]+)(:cancel)?(?:\?.*)?$/.exec(req.url ?? '');
      if (match && req.method === 'GET' && !match[2]) return respond(res, 200, asA2aTask(store.get(match[1])));
      if (match && req.method === 'POST' && match[2]) return respond(res, 200, asA2aTask(store.cancel(match[1])));
      return failure(res, 404, 'Unknown A2A operation');
    } catch (error) {
      const conflict = /already used/.test(error.message);
      const unknown = /Unknown task/.test(error.message);
      const tooLarge = /too large/.test(error.message);
      return failure(res, unknown ? 404 : conflict ? 409 : tooLarge ? 413 : 400, error.message,
        unknown ? 'TASK_NOT_FOUND' : undefined);
    }
  };
}
