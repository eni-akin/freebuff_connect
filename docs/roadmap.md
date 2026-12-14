# Implementation roadmap

## 1. Confirm the specification and test boundary

Completed during planning. The user confirmed public MCP tool tests plus live Codex and Freebuff acceptance runs. The [tracked specification](https://github.com/eni-akin/freebuff_connect/issues/1) carries the `ready-for-agent` label.

The MCP pilot and local A2A extension through milestone 7 are complete. On-demand startup is specified in milestone 9 below. Repository-preserving enforcement remains an independent milestone.

## 2. Define contracts and establish the bridge

Choose the implementation language and supported MCP SDK. Define task identifiers, tool inputs and outputs, lifecycle transitions, retry semantics, assignment ownership, and restart behavior. Start the local HTTP service and verify that each installed client can discover and invoke a minimal tool.

Exit condition — both clients demonstrably reach the same bridge service.

## 3. Implement persistent task exchange

Add project-bound sessions, SQLite persistence, ordered assignment delivery, structured reports, status inspection, and bounded receives. Verify queue order, report correlation, retries, and assignment acquisition through the public MCP boundary.

Exit condition — an assignment and result complete through the bridge with durable history.

## 4. Implement clarification and recovery

Add clarification exchanges, queued cancellation, acknowledged running cancellation, interrupted-state recovery, and explicit resume. Verify behavior across service restarts.

Exit condition — interruptions and control requests have observable, consistent outcomes.

## 5. Run the live review pilot

Use a disposable project with known review findings and record evidence for each acceptance check.

- [x] Request from this Codex chat reaches Freebuff and its full report returns.
- [x] Both agents confirm the selected project; the coordinator confirmed explicitly, and the worker's successful claim required its prior confirmation.
- [x] Review covers uncommitted changes and new files without modifying project files.
- [x] Disposable review runs used inspection-only shell commands and preserved project files at completion. The bridge detects end-state changes but cannot prevent edits or detect reverted transient changes; [host allowlist validation remains blocked](worker-permissions.md).
- [x] Report identifies reviewed changes and flags detected changes during review.
- [x] Two tasks queued together finished in order with distinct, correctly matched reports through the originating desktop chat and installed Freebuff.
- [x] Clarification reaches the coordinator and its answer reaches the worker through authenticated MCP clients.
- [x] Queued cancellation and acknowledged running cancellation work through installed clients.
- [x] Restart preserves task state/history and interrupted work requires explicit resume; installed Freebuff reclaimed and completed the resumed review.
- [x] Freebuff receives a second assignment after waiting between tasks in a manually started waiting turn.
- [x] Up-to-ten-minute waiting behavior and observed client timeouts are documented; the maximum MCP deadline remains unmeasured.

Exit condition — all acceptance checks pass, with failures investigated and retested. Record the actual startup commands, client configuration, waiting instruction, and stop procedure.

## 6. Review the pilot and confirm A2A design

Present evidence and remaining limitations to the user. Confirm the A2A protocol version, interface, capability description, and mapping to the established task lifecycle.

Exit condition — the user confirms the detailed A2A design.

Completed through the decisions recorded in [issue #9](https://github.com/eni-akin/freebuff_connect/issues/9).

## 7. Implement and validate the A2A extension

Expose an Agent Card and A2A task interface over the existing queue and history. Verify discovery, submission, status updates, and result retrieval from an A2A client while Freebuff continues receiving work through MCP.

Exit condition — an A2A-submitted review completes through the validated worker workflow.

Completed in the [isolated live A2A acceptance run](a2a-acceptance.md).

## 8. Enforce repository-preserving reviews

Track the [review enforcement milestone](https://github.com/eni-akin/freebuff_connect/issues/7) independently of the A2A extension. The current bridge checks project state at review completion. This later milestone will test an enforceable boundary for inspection-only commands and file reads, including commands or edits that change the project and transient changes reverted before completion.

Exit condition — an installed Freebuff run on a disposable project demonstrates the stated boundary and the runbook records its guarantee.

## 9. Start local reviews on demand from Codex

[Issue #11](https://github.com/eni-akin/freebuff_connect/issues/11) specifies saved project approval, cold bridge and worker startup, failure recovery, idle shutdown, report-only lookup, project switching, and persistent pause/revocation controls. Tickets #12–#17 track the implementation and installed-client acceptance.

The human-started workflow passed installed-client acceptance. Codex starts the bridge and queues a selected review. The user starts Freebuff and submits the task prompt while present. The A2A and coordinator MCP reports matched, and the reviewed files were preserved. The actual idle shutdown and bridge-only saved-report lookup were also observed. See the [startup guide and evidence](on-demand-startup.md).

Exit condition — an approved project completes a human-started cold delegation, its report is retrieved in Codex, the bridge stops after the idle period, and saved-report lookup starts only the bridge. Unattended worker startup remains deferred until a provider-supported integration is available. General task execution is specified in [issue #19](https://github.com/eni-akin/freebuff_connect/issues/19).
