import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { launch } from './launcher.js';

const server = new McpServer({ name: 'freebuff-launcher', version: '1.0.0' });
server.registerTool('freebuff_connect', {
  description: 'Prepare a human-started inspection-only review with Freebuff, manage it, or retrieve saved reports. This launcher works while the bridge is stopped. delegate defaults to manual execution and returns handoff. Show the exact terminalCommand and prompt to the user for this taskId. The user runs the command and submits the prompt while present. Use handoff with taskId to retrieve these instructions again. Each review needs a separate user submission. For a new or changed project, inspect first, show the project and launch configuration to the user, and call approve with its fingerprint only after explicit user approval. Planning alone does not need this tool. Unsupported requests such as fixes require offering a review and waiting for acceptance. Reuse requestId when retrying a delegation. Poll report for the result and status for launch failures. Use logs for live output. Ask how to proceed on PROJECT_BUSY. Resume interrupted work only when explicitly requested.',
  inputSchema: z.object({
    operation: z.string(), project: z.string(), fingerprint: z.string().optional(),
    requestId: z.string().optional(), title: z.string().optional(), instructions: z.string().optional(),
    taskId: z.string().optional(), answer: z.string().optional(),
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
