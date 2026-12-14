# On-demand local reviews

Ask Codex to have Freebuff review a project's uncommitted changes. The launcher starts the local bridge on port 3999 and saves the review through A2A. It returns a `handoff` containing the task ID, an exact terminal command, and a prompt. Codex displays both for you to run and submit yourself while present. Each review requires its own user submission.

The terminal command loads the existing private credential file in a subshell, removes the coordinator credential, exports worker authorization, and opens the approved Freebuff executable in the canonical project folder. Paths and arguments are shell quoted. Review any trust prompt for your configured MCP servers. The generated prompt confirms the project and calls `receive_task` with that review's `task_id`. It instructs Freebuff to report and end the turn. Other queued reviews wait for their own user initiation. Codex polls `report` to retrieve results.

Manual mode requires a task ID on every worker claim. A competing active review prevents another task from being claimed. Recovering the same active assignment is safe after a lost response. Use `handoff` with an existing `taskId` to display the command and prompt again.

**Automatic CLI execution remains blocked by the persistent provider refusal guard.** Manual mode permits local queueing and the user's MCP review. It has no automatic worker launch, terminal input injection, or retry execution. The guard stays on disk and continues blocking automatic execution across projects using that credential profile. The internal CLI retains an explicit `executionMode: "automatic"` option for supported workers and fixture tests. The Codex tool defaults to manual mode. An idle bridge can switch execution modes. Unfinished work must be resolved before a switch.

Freebuff documents a requirement that people initiate free sessions and remain present. Its terms also restrict relaying free access to other applications. The precise cross-agent handoff still lacks explicit provider endorsement. The final installed-client manual review must be initiated and supervised by the user. [Freebuff Terms of Service](https://freebuff.com/terms-of-service)

## Setup

Manual startup uses macOS launchd, Node.js with built-in SQLite, and an installed, authenticated Freebuff CLI. The internal automatic terminal adapter additionally uses `/usr/bin/python3`. Install the repository dependencies with `npm ci`. Configure the private role credentials and the home-level `freebuff-connect` MCP entry using the [pilot runbook](pilot.md). The worker entry must point to `http://127.0.0.1:3999/mcp` and reference `BRIDGE_WORKER_AUTHORIZATION`.

Register the launcher in Codex once, using absolute paths for Node and the checkout:

```sh
codex mcp add freebuff-launcher -- /absolute/path/to/node /absolute/path/to/freebuff_connect/src/launcher-mcp.js
```

Reload the MCP configuration or open a new Codex session to discover the `freebuff_connect` tool. Starting that tool server leaves the HTTP bridge and Freebuff stopped. It has no login-start registration. The launchd job is loaded only when needed, with automatic relaunch disabled, and its definition is stored outside the login startup directories.

For an existing manual pilot bridge, first finish or explicitly resolve its unfinished tasks, then stop its process or manually submitted launchd job. The launcher refuses to take over an unrelated listener on port 3999. Its new per-project databases live in its private state directory. The manual pilot's database is preserved at its existing location and remains usable with the manual bridge runbook.

## Project approval

Codex calls `inspect` with the project path. Show the user the canonical path, worker command, and launch configuration or changes before calling `approve` with the returned fingerprint. Approval persists across launcher and bridge restarts. Ordinary source edits keep it valid. Moving the project or changing the worker executable, installed Freebuff binary, or agent/MCP launch definitions requires fresh approval. Skill caches and the skill lock file are excluded from the launch fingerprint.

Private bearer credentials are loaded from the user's existing credential file. Worker processes receive the worker credential. The launcher reads the coordinator credential itself. Approval establishes the project and trusted launch configuration. Each assignment determines the work Freebuff may perform. See [general tasks](general-tasks.md) for execution tasks.

## Operations

The `freebuff_connect` tool takes an `operation` and a `project`. Its descriptions guide Codex through these operations:

| Operation | Behavior |
| --- | --- |
| `inspect` | Show approval and launch configuration without starting the bridge. |
| `approve` | Save the inspected fingerprint after user approval. |
| `delegate` | Start or reuse the project bridge, submit a review, and return its manual `handoff`. Supply a stable `requestId`, a `title`, and optional `instructions`. |
| `handoff` | Return the exact terminal command and prompt for an existing `taskId`. |
| `report` | Retrieve the A2A task and report by `taskId`. A cold lookup starts only the bridge. |
| `status` | Inspect task states and worker launch errors. This can start the bridge. |
| `logs` | Show the recent worker output and its private log location. Call repeatedly to observe progress. |
| `pause` | Persistently hold new claims while the active review finishes. |
| `unpause` | Enable pickup of queued work for an approved project. |
| `revoke` | Remove execution approval, cancel queued reviews, and request cancellation of claimed work. Reports remain readable. |
| `cancel` | Cancel or request cancellation of a specified task. |
| `reply` | Send an `answer` to the specified task's clarification request. |
| `retry` | In manual mode, keep queued work available for user pickup. Automatic mode retries worker startup. |
| `resume` | Explicitly requeue the specified interrupted task and return its manual handoff. |
| `stop` | Stop an idle bridge. Unfinished work must be resolved first. |

If submission loses its response, repeat the same `requestId` and content to recover the original task. In automatic mode, startup retries once if the worker fails before pickup. After two failures, `status` shows the error and saved task IDs. Explicit `retry` tries again without creating another review. A claimed task interrupted by worker failure or bridge restart requires `resume`.

One project uses port 3999 at a time. An idle bridge switches immediately to another approved project, using its own saved database. When the current project has unfinished work, Codex receives `PROJECT_BUSY` and asks how to proceed. Reports, status, pause, cancellation, and revocation remain accessible when a project's launch configuration has changed.

In manual mode, you control the Freebuff terminal and submit each review prompt yourself. For clarification, Codex can send `reply` and show the handoff again so you can continue the selected review. In automatic mode, the managed worker stops after the queue drains. The bridge shuts down after ten idle minutes. Pending clarification, interrupted work, held queued reviews, and pending cancellation keep it available. Reading a report refreshes the idle timer. Paused and revoked states persist. Reapproving a revoked project permits fresh reviews and preserves canceled task records.

Use `kind: "review"` for inspection and `kind: "task"` with an objective for general execution. The selected kind appears in the task handoff. Unsupported launcher operations return a capability explanation before startup.

## Direct launcher command

The same interface is available as one JSON request on standard input:

```sh
npm run --silent launcher <<'JSON'
{"operation":"delegate","project":"/absolute/path/to/project","requestId":"review-1","title":"Review changes"}
JSON
```

The output is a JSON result or error. Use `inspect` and `approve` first for a new project. `handoff`, `report`, `reply`, `resume`, and `cancel` require a task UUID.

## Validation boundary

Automated tests invoke the launcher through its command or stdio MCP interface and observe the public bridge behavior. A process fixture speaks the same MCP contract as Freebuff to exercise simultaneous cold submissions, retries, failure recovery, report lookup, clarification, project switching, pause, and revocation. These tests use short idle timers.

Manual acceptance requires the user to launch installed Freebuff and submit the generated task prompt while present. Local fixture tests verify the generated terminal command, task-specific claims, report retrieval, guard persistence, and absence of worker launch with and without a provider guard. Historical unattended acceptance used the default ten-minute timer. The automatic terminal adapter runs the installed interactive CLI in a private pseudo-terminal. Its behavior must be rechecked after changing the installed worker version. The bridge compares the review's input with project state at completion. Enforcement of host permissions remains tracked in issue #7.

## Installed-client evidence and remaining blocker

The development runs used a disposable Git project with modified `math.js` and untracked `new.js`, a separate task database, and port 3999. A stdio MCP client invoked the same `freebuff_connect` tool registered for Codex. Project approval was saved before the cold delegation.

Task `b1235a7c-cfbe-4869-afbe-3a45a80fced1` completed on 2026-12-14 at 06:28:09 UTC. Installed Freebuff reported the seeded addition-to-subtraction regression at `math.js:1`, accounted for both files, and recorded `changed_during_review: false`. File hashes matched the recorded review input. A worker log was available through the launcher, and the worker stopped after completion.

The later release-acceptance task `1865218c-74cd-466f-a7be-ce4d8f68dd87` remained queued because Freebuff refused the programmatically launched free-mode CLI before pickup. The refusal reported strike 1 of 5 on the account. Automatic pickup was stopped and that queued acceptance task was canceled. The refusal guard persists for the credential profile and blocks further execution attempts across projects and process restarts. Saved results and project controls remain available.

The CLI's public documentation describes it as an interactive client without an initial-prompt argument or scriptable JSON mode. A provider-supported execution method is needed to complete unattended-worker acceptance. The earlier accepted turns are development observations rather than proof that unattended free-mode usage is supported. [Freebuff CLI documentation](https://docs.freebuff.page/cli/)

The automated process fixture covers the worker contract and lifecycle independently of model inference. The remaining installed-worker acceptance blocker is tracked by ticket #17 under spec #11. The implementation is kept in a draft pull request until that blocker is resolved.

The real idle/report-lookup check passed on 2026-12-14. Observation began at 06:34:00 UTC with a report-only bridge and no worker. The bridge was still present at 9 minutes 54 seconds. At 06:44:43 UTC, after 642 idle seconds, its process and port 3999 listener were stopped. Retrieving the saved report through the launcher started a new bridge with no worker. The report's structured data matched coordinator MCP `get_task`, and the reviewed files still matched the claim hashes. The temporary bridge was stopped after verification.

Before manual startup was added, the automated suite passed all 26 tests. Node and Python syntax checks passed. A focused cold-start test also verified cleanup of temporary launchd registrations. The parallel review agents hit the account usage limit, so the standards and spec review was completed directly. Review fixes included one-shot launchd behavior, configuration and symlink approval checks, report-only startup, persistent project controls, and refusal-aware retry handling.


## Human-started installed-client acceptance

The manual flow passed on December 14, 2026 at 8:13 a.m. America/Indianapolis. The launcher approved a disposable Git project, started the bridge, and queued task `d69303fc-ba40-449f-9b67-730e2f0ecb91`. The user ran the generated terminal command and submitted the task-specific prompt in installed Freebuff while present.

Freebuff claimed the selected ID through MCP, reviewed the modified `math.js` and untracked `greeting.js`, and completed the task. It found the seeded regression at `math.js:1`, where addition had been changed to subtraction. The verifier retrieved the report through A2A and coordinator MCP and confirmed identical structured results. Both file hashes matched their values before delegation, and the bridge recorded `changed_during_review: false`.

The bridge reported manual execution mode with no managed worker process. The persistent provider refusal guard remained present. This accepts the human-started review path. Unattended execution still requires a supported provider integration. The disposable project's private `.git/manual-acceptance.json` contains the task, report, and verification results.
