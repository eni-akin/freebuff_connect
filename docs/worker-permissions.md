# Worker permissions investigation

The inspection-only pilot acceptance check is satisfied by the observed disposable runs, which used read-only shell commands and preserved project files at completion. This separate host-permissions investigation remains blocked on Freebuff 0.2.39. A local agent definition can replace the selected root's tool list, but the installed authenticated CLI rejected that customized catalog root before inference. No working restricted worker configuration is provided; the bridge cannot prevent edits or detect transient changes reverted before completion.

## Installed behavior checked on 2026-12-12

The CLI has no root-agent selector or read-only flag. Its selected model determines the root. Local `.agents/*.ts` definitions replace bundled roots with the same ID. Catalog selections use `base3-free-catalog`, which is appended separately before local definitions, so the CLI loader initially produces duplicate IDs. The SDK then processes definitions in order into an object keyed by ID: the later local definition wins. This last step was verified in the installed native executable and in a live saved run state; the duplicate does not leave the original root active.

Source inspected at official commit `e5994843a652ef80ace3763712304a1631d61bc5`:

- [CLI merge order](https://github.com/CodebuffAI/freebuff/blob/e5994843a652ef80ace3763712304a1631d61bc5/cli/src/utils/local-agent-registry.ts#L329).
- [SDK last-ID assignment](https://github.com/CodebuffAI/freebuff/blob/e5994843a652ef80ace3763712304a1631d61bc5/sdk/src/run-state.ts#L157).
- [Builtin dispatch allowlist](https://github.com/CodebuffAI/freebuff/blob/e5994843a652ef80ace3763712304a1631d61bc5/packages/agent-runtime/src/tools/tool-executor.ts#L418).
- [Catalog root model selection](https://github.com/CodebuffAI/freebuff/blob/e5994843a652ef80ace3763712304a1631d61bc5/cli/src/utils/freebuff-catalog-agent.ts).

The candidate excluded shell, edits, subagent tools, and `handleSteps`; it set `spawnableAgents: []`. Allowed builtins were `read_files`, `list_directory`, `glob`, and `code_search`. Explicit MCP entries allowed only the bridge's worker operations: `confirm_project`, `receive_task`, `complete_task`, `get_task`, `request_clarification`, and `acknowledge_cancellation`. MCP names require the `freebuff-connect/` server prefix. Other configured MCP servers must also be excluded or independently restricted: omitting a server from `toolNames` does not disable all its tools.

## Bounded live experiment

The disposable project was `/private/tmp/freebuff-readonly-V9pEez/project`; the bridge used port 39879 and stored its database outside the project. `math.js` was modified and `new.js` was untracked; `.agents/` was excluded from review input. Credentials and catalog handles were never printed or committed.

| Case | Observation |
| --- | --- |
| Copied credentials/settings in isolated config | CLI requested login. The original credential file contains a Keychain pointer; the Keychain namespace includes the original config path. Copying the pointer does not authenticate an isolated profile. No credential extraction or migration was attempted. |
| Authenticated native CLI with local catalog override and plain model ID | Saved trace selected the restricted system prompt. Run failed with `Free mode is only available for specific agent and model combinations.` |
| Authenticated native CLI, original root, no tools requested | Returned `OK`. The selected root's current opaque catalog model handle was retained privately for the next comparison. |
| Restricted root with that same current catalog handle | Saved run state contained the restricted allowlist and empty child list, but the run failed before any tool calls. |
| Installed `freebuff` npm launcher with the same restricted configuration | Reproduced the same failure, ruling out direct native-executable invocation as the difference. |

The final two runs reported: `Free mode is only available through the freebuff CLI.` The remaining error text instructed installing/running Freebuff and said direct API calls are unsupported. These runs did use the installed Freebuff CLI. This is an observed server admission failure for the customized-root candidate; the exact server-side predicate was not established.

The coordinator successfully confirmed the project and queued review task `137071f9-263c-4c81-89e9-bb5cea4dd6eb` through authenticated MCP. The worker never claimed it. An assert-based evidence check verified through `get_task` that the task remained `queued` without a report, and verified the selected restricted template, unchanged project bytes, absent shell/edit markers, and unchanged global settings/model preferences. No shell/edit denial or successful worker MCP read/review was established: execution stopped before those requested attempts.

Local receipts are in the original Freebuff project history under `~/.config/manicode/projects/project/chats/`: native restricted run `2026-12-12T23-52-41.583Z`, launcher restricted run `2026-12-12T23-53-33.187Z`, and original-root comparison `2026-12-12T23-51-24.520Z`. Raw run states include account-scoped catalog data and are intentionally not copied into the repository.

## Next supported step

If enforced host restrictions are needed, ask Freebuff for a supported way to restrict the selected CLI root while retaining free-mode admission and automatic catalog-handle refresh. A copied opaque handle is temporary and account-scoped, so it is unsuitable as reusable configuration even if admission succeeds later. Any future configuration must also cover model fallback and exclude unrelated MCP capabilities. A separate OS sandbox is another implementation path requiring its own design and live validation. Prompt instructions alone do not enforce the inspection-only policy, even though the observed review commands complied with it.
