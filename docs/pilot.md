# Read-only MCP review pilot

## Runbook

Node.js 22 or newer and Git are required. Choose a Git worktree and put the task database outside it. From this repository, install dependencies with `npm ci`.

Create the credentials once in a private file outside every checkout (do not repeat this step on restart):

```sh
(umask 077
 mkdir -p "$HOME/.config/freebuff-connect"
 test -e "$HOME/.config/freebuff-connect/tokens.env" || {
   printf 'export BRIDGE_COORDINATOR_TOKEN=%s\n' "$(openssl rand -hex 32)"
   printf 'export BRIDGE_WORKER_TOKEN=%s\n' "$(openssl rand -hex 32)"
 } > "$HOME/.config/freebuff-connect/tokens.env")
```

In the terminal that starts the bridge, load those credentials and run:

```sh
source "$HOME/.config/freebuff-connect/tokens.env"
npm start -- --project /absolute/path/to/project --db /absolute/path/to/tasks.sqlite --port 3999
```

The bridge prints its URL and stays in the foreground. Stop it with Ctrl-C. Reuse the credentials and database after restart. Both clients connect to `http://127.0.0.1:3999/mcp` using Streamable HTTP; an absent or incorrect role credential is rejected.

### Codex desktop coordinator

Merge this table into the user-level `~/.codex/config.toml` (do not replace existing configuration):

```toml
[mcp_servers.freebuff-connect]
url = "http://127.0.0.1:3999/mcp"
bearer_token_env_var = "BRIDGE_COORDINATOR_TOKEN"
```

`bearer_token_env_var` names the raw token variable; Codex supplies the `Bearer` prefix. A terminal `export` does not update an already running GUI app. On macOS, load the same private file in a terminal and provide the variable to subsequently launched GUI processes:

```sh
source "$HOME/.config/freebuff-connect/tokens.env"
launchctl setenv BRIDGE_COORDINATOR_TOKEN "$BRIDGE_COORDINATOR_TOKEN"
```

Fully quit and reopen the desktop app after this step. `launchctl` environment values last only for the login session; repeat the step after logging in again. Keep the bridge running, inspect the app's MCP server status, and call `confirm_project` to verify connection. The [official MCP instructions](https://developers.openai.com/codex/mcp/) describe shared configuration and the desktop Restart action; the [configuration reference](https://developers.openai.com/codex/config-reference/) documents the token field. Restarting the MCP connection can reload configuration, but cannot inject a newly exported variable into an existing app process. The originating desktop chat successfully used the connection in the later pilot run; do not assume a file edit hot-loads tools into an active turn.

To remove the GUI token from the login environment after stopping the pilot, run `launchctl unsetenv BRIDGE_COORDINATOR_TOKEN`, then fully quit the app. The private file remains available for the next manual start.

### Freebuff CLI worker

Merge this entry into `~/.agents/mcp.json` (preserve any other servers):

```json
{
  "mcpServers": {
    "freebuff-connect": {
      "type": "http",
      "url": "http://127.0.0.1:3999/mcp",
      "headers": { "Authorization": "$BRIDGE_WORKER_AUTHORIZATION" }
    }
  }
}
```

Start Freebuff from a terminal with the worker credential loaded:

```sh
source "$HOME/.config/freebuff-connect/tokens.env"
export BRIDGE_WORKER_AUTHORIZATION="Bearer $BRIDGE_WORKER_TOKEN"
freebuff --cwd /absolute/path/to/project --trust-agents
```

The JSON references the entire authorization header value, including `Bearer`. Never put a token in the JSON or repository. Home-level config avoids changing review input; it also overrides same-name project entries. Review the project's `.agents` files before using `--trust-agents`. Freebuff's [MCP documentation](https://docs.freebuff.page/mcp-servers/), [remote config schema](https://github.com/CodebuffAI/freebuff/blob/main/common/src/types/mcp.ts), and [HTTP client](https://github.com/CodebuffAI/freebuff/blob/main/common/src/mcp/client.ts) confirm `type`, `url`, `headers`, and environment substitution. These configuration fields were checked against the official documentation/source on 2026-12-12; the desktop connection was verified in the later pilot run.

Coordinator sequence:

1. Call `confirm_project` with `agent: "coordinator"` and the canonical project path (`realpath` output on macOS).
2. Call `submit_review` with a stable `request_id`, title, and instructions allowing shell commands only to inspect the project, with no repository affecting commands or file edits.
3. Use `get_task` for status, clarification messages, and the complete report. Reply with `reply_clarification` if needed.

Worker instruction for the active Freebuff turn:

> Confirm the canonical project path with `confirm_project` as `worker`. Call `receive_task` at short intervals for at most ten minutes. If it returns null, keep waiting within this turn. On a review, read every path in `review_input.changes` and surrounding code as needed. Shell commands may inspect the project, but must not affect the repository or edit files. Submit `complete_task` with `summary`, file-located `findings`, `checks`, `unverified`, and `reviewed_files` containing every path in the claim snapshot. Check for clarification or cancellation through the task tools. End the waiting turn at the deadline.

`receive_task` is an immediate, bounded call; it does not hold a connection open. A queued task cannot wake an idle Freebuff turn. Start a new waiting turn explicitly if the previous one has ended. A repeated receive returns the current active assignment, so the worker can recover from a lost response. The bridge records changed paths, index entries, and hashes on claim, then compares them at completion. `changed_during_review` detects end-state differences between those two observations; a transient change that is reverted between them is not detected. The bridge verifies the worker's file list, but cannot prove each file was actually read or prevent host-level edits or commands that affect the repository.

## Evidence from 2026-12-12

The subsequent [worker permissions investigation](worker-permissions.md) tested an enforced tool allowlist on the installed CLI. The restricted root was selected, but Freebuff rejected it before inference; tool-level command/edit denial and worker MCP success under that configuration remain unverified. The observed disposable reviews satisfy the inspection-only policy at completion, but the prompt-only worker instruction above is not an enforced permissions boundary.

The disposable project was `/private/tmp/freebuff-live-pxAHDh/project` and the bridge used port 39877. `math.js` was modified from addition to subtraction; `new.js` was untracked. The task database was outside the project. `.agents/mcp.json` was excluded through `.git/info/exclude`.

| Check | Observed result |
| --- | --- |
| Installed Freebuff CLI MCP connection | Freebuff 0.2.39 confirmed the canonical project and called `receive_task` and `complete_task` through the bridge. |
| First read-only review | Task `06c34b73-15b2-473d-9489-7053d3ce32ec` completed with both files in `reviewed_files` and a finding at `math.js:1`. |
| Second task after idle interval | Task `7a28c580-40b2-4539-ac8d-27d26044f4ba` was queued 23 seconds after the first completed, during a manually started second waiting turn. Freebuff claimed it within one second and completed it. This does not establish autonomous wake-up after a turn ends. |
| Input and project preservation | Both reports recorded the modified and untracked files; `changed_during_review` was false. After the run, Git status remained `M math.js` and `?? new.js`, and both file SHA-256 values matched the claim snapshots. |
| Installed Codex CLI retrieval | A separate Codex 0.159.0 CLI session called `get_task` and presented the second report's finding, file list, and change flag. This was not the originating desktop chat. |
| Originating desktop chat roundtrip | In a later run against `/Users/eniola/.local/state/freebuff-connect/desktop-pilot/project`, this chat called `confirm_project` as coordinator and queued task `2bc94108-d398-4f48-9915-02c9b1b1463f` with `submit_review`. Freebuff 0.2.39 claimed and completed it at 2026-12-13T00:08:02Z. This chat retrieved the complete report with `get_task`: a `math.js:1` finding, `reviewed_files` of `math.js` and `new.js`, and `changed_during_review: false`. Afterward, Git status remained `M math.js` and `?? new.js`; `npm test` passed all 12 tests. |
| Two queued desktop reviews | In the originating desktop chat, the coordinator explicitly confirmed the project and queued tasks `c3877460-48c6-46b7-b2cf-5e1bd7e869e9` and `faaa08af-9120-4f4f-9a97-e5cfaa65dec6` at 2026-12-13T00:32:06.288Z and 00:32:06.296Z. Freebuff 0.2.39 claimed the first at 00:32:16.917Z and completed it at 00:32:30.721Z, then claimed the second at 00:32:33.044Z and completed it at 00:32:39.791Z. Each task returned its own correlated report with the correct `math.js` subtraction finding and `math.js` and `new.js` in `reviewed_files`. A successful `receive_task` claim implies the worker had confirmed the same project. After both reviews, Git status remained `M math.js` and `?? new.js`, with no extra changes. |
| Live clarification | Installed Freebuff 0.2.39 requested clarification through the bridge; an authenticated coordinator MCP client replied, and Freebuff received the answer and completed the review. |
| Live queued cancellation | Codex CLI changed task `7efe4479` from queued to cancelled during the post-fix run on commit `22bdfd7`. |
| Live restart and resume | Freebuff moved task `034cc8ab` from active to awaiting clarification. Restart marked it interrupted; Codex CLI explicitly requeued it with `resume_task`, and Freebuff reclaimed it and completed the review of both files. |
| Live running cancellation | The coordinator requested cancellation while Freebuff held an active task; Freebuff acknowledged the cancellation through the bridge. |
| Approval behavior | A read-only Codex CLI run with approval policy `never` blocked `get_task` as requiring approval. A separate disposable run with approvals bypassed succeeded. The originating desktop chat later completed the roundtrip; live tool reload remains unverified. |
| Worker inspection commands | Under the earlier no-command instruction, the first waiting turn ran read-only `git status` and `git log`; the second ran no project commands. Later runs used `git show :math.js` during review and shell `sleep`/`date` while waiting; one `sleep` hit a 40-second timeout. The desktop roundtrip report disclosed a read-only `git diff`. The observed review commands fit the revised inspection-only policy; `sleep` and `date` were used while waiting. The recorded project bytes and Git status were unchanged by the reviews; the bridge cannot enforce host permissions or detect reverted transient edits. |
| Call deadlines | The later empty-queue wait lasted 599 seconds with 21 null `receive_task` results and no MCP timeout. One shell `sleep` timed out at 40 seconds; that was not an MCP call. The maximum Freebuff MCP deadline remains unmeasured. |

Public MCP boundary tests cover queue order, retry conflict, competing receives, clarification, queued and running cancellation, restart interruption, explicit resume, reviewed input, change detection, and report completeness. Clarification and running cancellation were also exercised with installed Freebuff and an authenticated coordinator MCP client. The post-fix run on `22bdfd7` additionally exercised queued cancellation and restart/resume with Freebuff 0.2.39 and Codex CLI 0.159.0, as recorded above. The originating desktop chat retrieved a complete Freebuff report and later retrieved two distinct, correctly matched reports for tasks queued together. The disposable projects retained their review changes, satisfying the revised inspection-only acceptance check for those runs. Autonomous wake-up after a worker turn ends and enforced host restrictions remain unverified.
