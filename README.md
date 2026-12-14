# Freebuff Connect

Connect Codex and a terminal-based Freebuff agent through a local MCP task bridge with an A2A review interface.

## Project status

The local MCP task exchange, recovery tools, and A2A review interface have passed installed-client acceptance. On-demand local startup is available through a Codex launcher tool.

Delegation now starts the bridge and returns the terminal command and prompt for one task ID. You start and supervise Freebuff yourself. The persistent refusal guard continues to block programmatic CLI execution. Manual startup has local fixture coverage, with a user-supervised installed-client run still pending. Review the [startup status and operating guide](docs/on-demand-startup.md) before using it.

See [on-demand startup](docs/on-demand-startup.md) to delegate reviews from Codex with the bridge and Freebuff stopped, retrieve saved reports, and manage project approval.

## Run the bridge

Node.js 22 or newer is required for its built-in SQLite module.

```sh
npm ci
export BRIDGE_COORDINATOR_TOKEN="$(openssl rand -hex 32)"
export BRIDGE_WORKER_TOKEN="$(openssl rand -hex 32)"
npm start -- --project /absolute/path/to/project --db /absolute/path/to/tasks.sqlite --port 3999
```

The service binds only to `127.0.0.1`. Connect both MCP clients to `http://127.0.0.1:3999/mcp` using Streamable HTTP. Configure each client to send `Authorization: Bearer <token>` on every MCP request, with its own role's token. Keep these tokens private and reuse them when restarting the bridge. Start and stop it manually. Keep the database outside the reviewed project if you want its working tree to remain unchanged.

Each client first calls `confirm_project` with the same canonical `project_path` and its credential's `agent` role (`coordinator` or `worker`). The coordinator calls `submit_task` with a stable `request_id`, title, and instructions. Repeating the same request returns the original task; changing its content with the same ID returns an error. The worker calls `receive_task` to claim the oldest queued assignment, then `complete_task` with a report containing `summary`, `findings`, `checks`, and `unverified`. If a receive response is lost, repeating `receive_task` returns the active assignment.

For a read-only review, use `submit_review`. The selected project must be a Git worktree. When the worker claims it, the bridge uses read-only Git status, index entries, and file hashing to record tracked changes and all untracked files. `receive_task` returns `review_input` with paths, status codes, content hashes, index entries, and a fingerprint. The worker reads every listed file and sends `reviewed_files` alongside the normal report fields. Shell commands may inspect the project but must not affect the repository or edit files. The bridge rejects a report that omits a listed file and adds `reviewed_input` to the saved result, including `changed_during_review` and a completion fingerprint. This comparison detects end-state file changes, but cannot prevent edits or detect transient changes reverted before completion. Ignored files are outside the review input. Keep the SQLite database outside the project.

During work, the worker can call `request_clarification` with `task_id` and `message`; the task becomes `awaiting_clarification`. The coordinator answers with `reply_clarification`, returning it to `active`. Either participant can inspect status, messages, history, and result using `get_task` (`agent: "worker"` for the worker; omitted for the coordinator).

The coordinator can call `request_cancellation`. A queued task becomes `cancelled` immediately and cannot be claimed. For claimed work, `cancellation_requested` becomes true while the task retains its current status; the worker calls `acknowledge_cancellation` after stopping, which marks it `cancelled`. A restart marks active or clarification-waiting work `interrupted`; the coordinator must call `resume_task` to requeue it. Pending cancellation survives restart and must be acknowledged instead of resumed.

Run the public MCP boundary tests with `npm test`.

## A2A review interface

An A2A client can discover the review skill at `http://127.0.0.1:3999/.well-known/agent-card.json`. The card is public and lists the HTTP+JSON interface, protocol version 1.0, and bearer authentication. Send `Authorization: Bearer <coordinator token>` and `A2A-Version: 1.0` on task requests. Send `Content-Type: application/a2a+json` with messages.

Submit a review with `POST /message:send`. The message needs a stable `messageId` and a data part containing `operation`, the canonical selected `project` path, a `title`, and optional `instructions`:

```json
{"message":{"messageId":"review-request-1","role":"ROLE_USER","parts":[{"data":{"operation":"review","project":"/absolute/path/to/project","title":"Review changes","instructions":"Pay attention to error handling"}}]}}
```

The response contains a task ID. Retry the same message ID and content after a lost response to retrieve the same task. A changed request with that ID fails. Use `GET /tasks/{id}` to poll. A completed task has a report artifact with a text summary and structured JSON data. Freebuff still claims and completes this assignment through MCP.

When the task requests clarification, send another message to `POST /message:send` with the task ID and a data part such as `{"answer":"Focus on error handling"}`. An interrupted task requires a message with that task ID and `{"operation":"resume"}`. Use `POST /tasks/{id}:cancel` to cancel. For claimed work, the returned task keeps a pending cancellation indication until the worker acknowledges it.

See the [pilot runbook and observed evidence](docs/pilot.md) for client setup, waiting instructions, and limitations.
See the [A2A acceptance run](docs/a2a-acceptance.md) for isolated client setup and live cross-interface evidence.

## Intended workflow

1. Start the local bridge and Freebuff manually.
2. Select one local project and instruct Freebuff to wait for work.
3. Ask Codex to assign a review of that project's uncommitted changes.
4. Freebuff receives the assignment, reads the code, and returns a structured report.
5. Codex gathers the findings and presents them in the originating chat.

The bridge uses MCP over local HTTP and SQLite for persistent tasks, results, and status history. Freebuff processes one task at a time. The first pilot permits reading files, inspecting existing test results, and running shell commands that only inspect the project. Commands that affect the repository and file edits require separately authorized tasks.

## Planning documents

- [Tracked specification — issue #1](https://github.com/eni-akin/freebuff_connect/issues/1)

- [Feature specification](docs/spec.md)
- [Implementation roadmap and acceptance checks](docs/roadmap.md)

## Terms

- **Bridge** — the local service through which agents exchange work.
- **Session** — a collaboration tied to one selected project.
- **Task** — an assignment with an identifier, status, messages, and eventual result.
- **MCP** — Model Context Protocol, used by Codex and Freebuff to call bridge tools.
- **A2A** — Agent2Agent Protocol, used for discovery and review task exchange with additional compatible clients.

## Known integration questions

Live testing must establish whether Freebuff continues waiting between assignments, how its tool-call deadlines behave, and how bridge tools become available in the Codex desktop session. An incoming queued task needs an actively waiting agent to receive it.
