# Read-only MCP review pilot

## Runbook

Node.js 22 or newer and Git are required. Choose a Git worktree and put the task database outside it:

```sh
npm ci
export BRIDGE_COORDINATOR_TOKEN="$(openssl rand -hex 32)"
export BRIDGE_WORKER_TOKEN="$(openssl rand -hex 32)"
npm start -- --project /absolute/path/to/project --db /absolute/path/to/tasks.sqlite --port 3999
```

The bridge prints its URL and stays in the foreground. Stop it with Ctrl-C. Both clients use `http://127.0.0.1:3999/mcp` as a Streamable HTTP MCP server. Configure Codex to send `Authorization: Bearer <BRIDGE_COORDINATOR_TOKEN>` and Freebuff to send `Authorization: Bearer <BRIDGE_WORKER_TOKEN>` on every request. A client without its role credential cannot connect. Reuse the same credentials after a bridge restart. A running desktop chat may need a new session before newly configured tools appear.

For Freebuff CLI, configure its MCP connection with the worker authorization header and launch `freebuff --cwd /absolute/path/to/project --trust-agents`. The earlier pilot used this unauthenticated configuration, which no longer connects to the bridge:

```json
{"mcpServers":{"freebuff-connect":{"type":"http","url":"http://127.0.0.1:3999/mcp"}}}
```

Keep `.agents/mcp.json` outside the review input or exclude it from Git status if it is temporary pilot configuration. Freebuff's [MCP documentation](https://docs.freebuff.page/mcp-servers/) describes the project trust and config behavior.

Coordinator sequence:

1. Call `confirm_project` with `agent: "coordinator"` and the canonical project path (`realpath` output on macOS).
2. Call `submit_review` with a stable `request_id`, title, and read-only review instructions.
3. Use `get_task` for status, clarification messages, and the complete report. Reply with `reply_clarification` if needed.

Worker instruction for the active Freebuff turn:

> Confirm the canonical project path with `confirm_project` as `worker`. Call `receive_task` at short intervals for at most ten minutes. If it returns null, keep waiting within this turn. On a review, read every path in `review_input.changes` and surrounding code as needed. Do not execute project commands or edit files. Submit `complete_task` with `summary`, file-located `findings`, `checks`, `unverified`, and `reviewed_files` containing every path in the claim snapshot. Check for clarification or cancellation through the task tools. End the waiting turn at the deadline.

`receive_task` is an immediate, bounded call; it does not hold a connection open. A queued task cannot wake an idle Freebuff turn. Start a new waiting turn explicitly if the previous one has ended. A repeated receive returns the current active assignment, so the worker can recover from a lost response. The bridge records changed paths, index entries, and hashes on claim, then compares them at completion. `changed_during_review` detects differences between those two observations; a transient change that is reverted between them is not detected. The bridge verifies the worker's file list, but cannot prove each file was actually read or prevent host-level edits or command execution.

## Evidence from 2026-12-12

The disposable project was `/private/tmp/freebuff-live-pxAHDh/project` and the bridge used port 39877. `math.js` was modified from addition to subtraction; `new.js` was untracked. The task database was outside the project. `.agents/mcp.json` was excluded through `.git/info/exclude`.

| Check | Observed result |
| --- | --- |
| Installed Freebuff CLI MCP connection | Freebuff 0.2.39 confirmed the canonical project and called `receive_task` and `complete_task` through the bridge. |
| First read-only review | Task `06c34b73-15b2-473d-9489-7053d3ce32ec` completed with both files in `reviewed_files` and a finding at `math.js:1`. |
| Second task after idle interval | Task `7a28c580-40b2-4539-ac8d-27d26044f4ba` was queued 23 seconds after the first completed, during a manually started second waiting turn. Freebuff claimed it within one second and completed it. This does not establish autonomous wake-up after a turn ends. |
| Input and project preservation | Both reports recorded the modified and untracked files; `changed_during_review` was false. After the run, Git status remained `M math.js` and `?? new.js`, and both file SHA-256 values matched the claim snapshots. |
| Installed Codex CLI retrieval | A separate Codex 0.159.0 CLI session called `get_task` and presented the second report's finding, file list, and change flag. This was not the originating desktop chat. |
| Live clarification | Installed Freebuff 0.2.39 requested clarification through the bridge; an authenticated coordinator MCP client replied, and Freebuff received the answer and completed the review. |
| Live running cancellation | The coordinator requested cancellation while Freebuff held an active task; Freebuff acknowledged the cancellation through the bridge. |
| Approval behavior | A read-only Codex CLI run with approval policy `never` blocked `get_task` as requiring approval. A separate disposable run with approvals bypassed succeeded. Desktop approval and live tool reload remain unverified. |
| Worker command restriction | In the first waiting turn, Freebuff ran read-only `git status` and `git log` despite the instruction not to execute project commands. The second turn did not run project commands. In later runs it also ran `git show :math.js` during review and shell `sleep`/`date` while waiting; one shell `sleep` hit a 40-second timeout. The bridge cannot enforce host permissions. |
| Call deadlines | The later empty-queue wait lasted 599 seconds with 21 null `receive_task` results and no MCP timeout. One shell `sleep` timed out at 40 seconds; that was not an MCP call. The maximum Freebuff MCP deadline remains unmeasured. |

Public MCP boundary tests cover queue order, retry conflict, competing receives, clarification, queued and running cancellation, restart interruption, explicit resume, reviewed input, change detection, and report completeness. Clarification and running cancellation were also exercised with installed Freebuff and an authenticated coordinator MCP client; queued cancellation and restart were not exercised with installed clients. The disposable project remained unchanged in the later runs. The desktop chat to terminal to same chat path remains unverified because this chat did not load the new MCP connection. Autonomous wake-up after a worker turn ends also remains unverified.
