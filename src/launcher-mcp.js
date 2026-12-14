import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { launch } from './launcher.js';

const server = new McpServer({ name: 'freebuff-launcher', version: '1.0.0' });
server.registerTool('freebuff_connect', {
  description: 'Delegate a human-started Freebuff review or general task, manage it, or retrieve saved reports. Set kind to review or task according to the user request; task requires instructions describing the objective and any authorized external actions. Existing project approval applies to both. The launcher works while the bridge is stopped. delegate returns a handoff. Show its exact terminalCommand and prompt to the user. The user runs the command and submits the prompt while present for each task. For a new or changed project, inspect first, show the project and launch configuration, and approve its fingerprint after user approval. Reuse requestId when retrying. Poll report for the result, verify the outcome independently where possible, and use status or logs for progress. Check partial work before resuming an interrupted task. Ask how to proceed on PROJECT_BUSY.',
  inputSchema: z.object({
    operation: z.string(), project: z.string(), fingerprint: z.string().optional(),
    requestId: z.string().optional(), title: z.string().optional(), instructions: z.string().optional(), kind: z.enum(['review', 'task']).optional(),
    taskId: z.string().optional(), answer: z.string().optional(), reconciliation: z.string().optional(),
  }),
}, async request => {
  try {
    const result = await launch(request);
    return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.error ? { isError: true } : {}) };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: error.code ?? 'LAUNCHER_ERROR', error: error.message }) }] };
  }
});
await server.connect(new StdioServerTransport());
