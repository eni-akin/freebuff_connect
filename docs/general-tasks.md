# General tasks through Freebuff Connect

Codex can delegate a review or a general task in an approved project. Project approval covers the canonical location and trusted launch configuration. The assignment determines the work Freebuff may perform. Each task requires the user to launch Freebuff and submit the generated prompt while present.

Use `freebuff_connect` with `operation: "delegate"`, `kind: "task"`, a stable `requestId`, `title`, `project`, and nonempty `instructions` describing the desired outcome and success criteria. The launcher starts the bridge, queues the task through A2A, and returns a task ID and handoff. A review uses `kind: "review"` or omits kind. Use `handoff` with the task ID to recover the exact prompt. A running launcher MCP server may need reloading to import the updated tool description and schema.

For general tasks, Freebuff may inspect and edit files, run commands and tests, install dependencies, and use Git as needed for the assigned outcome. The task instructions must explicitly authorize a merge, deployment, publication, remote deletion, or purchase before Freebuff performs it. Independent work may use a separate worktree. A task concerning uncommitted changes uses the selected checkout and preserves unrelated work. The project boundary is conveyed through routing and instructions; the installed host's own permissions determine actual filesystem and command access.

The worker calls `receive_task` with the selected task ID. It can call `report_progress` with a summary, completed actions, and remaining work. It should save progress after meaningful partial work and before consequential external actions, then record their result. Codex can read that progress through `report` or `status`. On cancellation, partial work remains in the checkout and progress remains readable. Before explicit `resume`, Codex and the worker must inspect local and external state, especially when a push or deployment may have completed before an interruption. If an external action's outcome is uncertain, resolve that uncertainty before repeating it.

The worker completes a task with `summary`, `findings`, `checks`, and `unverified`, plus relevant `changed_files`, `commits`, `pull_requests`, `artifacts`, and `external_actions`. The A2A report identifies this as a task result. Codex verifies the requested outcome using available evidence, such as the diff, tests, PR, or deployed revision, and reports any part it cannot independently confirm. Reviews retain their existing changed-file coverage and preservation checks.

The persistent provider refusal guard continues to block automatic free-mode CLI execution. Human-started tasks do not launch a managed worker. See [on-demand startup](on-demand-startup.md) for setup and the review acceptance record.

## Installed-client acceptance

On December 14, 2026, the user started installed Freebuff and submitted the generated prompt for task `fc4738e1-c567-4a97-8508-720795ccb307`. The approved disposable project had a seeded `add()` regression. Its test failed before delegation because `add(2, 3)` returned `-1` instead of `5`.

Freebuff claimed the selected task through MCP, changed `math.js` from subtraction to addition, ran the test, committed and pushed `001c89d`, and opened [draft PR #1](https://github.com/eni-akin/freebuff-connect-task-acceptance/pull/1) against `main`. Codex retrieved the A2A task result under the original ID, then independently ran `npm test` with one passing test, inspected the one-line diff, and verified the PR's base, branch, commit, draft state, and sole changed file. The disposable repository's working tree was clean after the run. This completes the installed-client execution acceptance in [issue #19](https://github.com/eni-akin/freebuff_connect/issues/19).
