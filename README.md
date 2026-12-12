# Freebuff Connect

Connect Codex and a terminal-based Freebuff agent through a local MCP task bridge, then extend the validated workflow with an A2A interface.

## Project status

The local MCP task exchange is implemented. Client integration and the remaining pilot lifecycle tools are tracked in the roadmap.

## Run the bridge

Node.js 22 or newer is required for its built-in SQLite module.

```sh
npm ci
npm start -- --project /absolute/path/to/project --db /absolute/path/to/tasks.sqlite --port 3999
```

The service binds only to `127.0.0.1`. Connect both MCP clients to `http://127.0.0.1:3999/mcp` using Streamable HTTP. Start and stop it manually. Keep the database outside the reviewed project if you want its working tree to remain unchanged.

Each client first calls `confirm_project` with the same canonical `project_path` and its `agent` role (`coordinator` or `worker`). The coordinator calls `submit_task` with a stable `request_id`, title, and instructions. Repeating the same request returns the original task; changing its content with the same ID returns an error. The worker calls `receive_task` to claim the oldest queued assignment, then `complete_task` with a report containing `summary`, `findings`, `checks`, and `unverified`. The coordinator calls `get_task` for status, history, and result. A restart marks active work `interrupted`; the coordinator must call `resume_task` to requeue it.

Run the public MCP boundary tests with `npm test`.

## Intended workflow

1. Start the local bridge and Freebuff manually.
2. Select one local project and instruct Freebuff to wait for work.
3. Ask Codex to assign a review of that project's uncommitted changes.
4. Freebuff receives the assignment, reads the code, and returns a structured report.
5. Codex gathers the findings and presents them in the originating chat.

The bridge uses MCP over local HTTP and SQLite for persistent tasks, results, and status history. Freebuff processes one task at a time. The first pilot permits reading files and existing test results. Editing and executing project commands require separately authorized tasks.

## Planning documents

- [Tracked specification — issue #1](https://github.com/eni-akin/freebuff_connect/issues/1)

- [Feature specification](docs/spec.md)
- [Implementation roadmap and acceptance checks](docs/roadmap.md)

## Terms

- **Bridge** — the local service through which agents exchange work.
- **Session** — a collaboration tied to one selected project.
- **Task** — an assignment with an identifier, status, messages, and eventual result.
- **MCP** — Model Context Protocol, used by Codex and Freebuff to call bridge tools.
- **A2A** — Agent2Agent Protocol, planned for discovery and task exchange with additional compatible clients.

## Known integration questions

Live testing must establish whether Freebuff continues waiting between assignments, how its tool-call deadlines behave, and how bridge tools become available in the Codex desktop session. An incoming queued task needs an actively waiting agent to receive it.
