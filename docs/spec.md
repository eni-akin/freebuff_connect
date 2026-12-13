# Local MCP collaboration pilot and A2A extension

## Problem Statement

The user works with Codex in a desktop chat and Freebuff in a terminal. The agents have separate conversations, and coordinating assignments and results currently requires manual transfer. The user wants to direct work in Codex, observe Freebuff in the terminal, and evaluate dependable collaboration on a local project before introducing standard A2A interoperability.

## Solution

Provide a manually started local bridge that both agents access through MCP tools. Codex coordinates assignments. Freebuff receives queued work, asks for clarification when needed, and returns structured results. The bridge preserves task history across restarts.

Start with read-only reviews of uncommitted changes. Validate the complete workflow with the installed clients. After the pilot passes and the user confirms the next design, expose the same workflow through an A2A interface backed by the existing task store.

## User Stories

1. As a user, I want to direct collaboration from Codex, so that I have one place to assign work and receive results.
2. As a user, I want to watch Freebuff in my terminal, so that I can follow its work.
3. As a user, I want to start and stop the local bridge explicitly, so that I control when the collaboration service runs.
4. As a user, I want to launch Freebuff and give it a waiting instruction, so that subsequent assignments can arrive during that session.
5. As a user, I want each session tied to one selected project folder, so that assignments refer to the intended checkout.
6. As a coordinating agent, I want both agents to confirm the project folder, so that a path mismatch is detected before review.
7. As a coordinating agent, I want to submit a task with a stable identifier, so that I can follow its progress and match its replies.
8. As a worker agent, I want to receive one assignment at a time, so that I can complete work in queue order.
9. As a user, I want additional assignments queued, so that I can request follow-up work while a review is underway.
10. As a worker agent, I want bounded waiting calls, so that I can check for assignments within client tool deadlines.
11. As a user, I want waiting experiments to last up to ten minutes, so that each pilot run has a clear endpoint.
12. As a user, I want a second assignment delivered after an idle interval, so that I can evaluate ongoing collaboration.
13. As a user, I want all uncommitted changes and new files covered, so that the review reflects my current work.
14. As a worker agent, I want to read surrounding code, so that findings account for relevant context.
15. As a user, I want the review to preserve project files, so that review does not alter my work.
16. As a user, I want commands that affect the repository and fixes to require separate authorization, so that I control actions beyond inspection.
17. As a user, I want each review to identify its input changes, so that I understand what was evaluated.
18. As a user, I want changes detected during review flagged, so that I can judge whether findings still apply.
19. As a worker agent, I want to request clarification, so that I can resolve ambiguity before continuing.
20. As a coordinating agent, I want clarification messages attached to their task, so that answers reach the correct assignment.
21. As a user, I want to cancel queued tasks, so that obsolete assignments are skipped.
22. As a user, I want running cancellation requests acknowledged by Freebuff, so that I know when work has actually stopped.
23. As a user, I want tasks, replies, and status history saved locally, so that I can inspect prior runs.
24. As a user, I want interrupted work to require explicit resumption, so that a restart does not silently repeat an assignment.
25. As a user, I want a review summary and findings with file locations, so that I can act on the results.
26. As a user, I want checks performed and unverified areas reported, so that I understand the review's limits.
27. As a coordinating agent, I want to retrieve the complete report, so that I can explain Freebuff's findings in the originating chat.
28. As a user, I want integration failures and early exits from waiting visible, so that we can diagnose the pilot.
29. As a future A2A client, I want to discover the review capability through an Agent Card, so that I can identify available work.
30. As a future A2A client, I want to submit a review and retrieve its status and result, so that I can participate through a standard interface.
31. As a user, I want the A2A extension to reuse the task queue and history, so that collaboration remains consistent across interfaces.
32. As a user, I want to review pilot evidence before confirming the A2A design, so that the next phase reflects observed behavior.

## Implementation Decisions

- Run one local HTTP bridge service on the user's Mac. Both clients connect through MCP. Use SQLite for persistent task state, messages, results, and status history.
- Keep the session associated with one selected project folder and confirm that selection with both agents before work begins.
- Codex coordinates work. Freebuff handles one task at a time, with additional assignments queued in order.
- Provide public tool capabilities for submission, receipt, status inspection, clarification, replies, result submission, cancellation requests, and explicit resumption. Exact names and schemas remain implementation work.
- Use stable task identifiers to correlate assignments and responses. Define retry handling and atomic assignment acquisition before building queue operations so retries cannot create duplicate work.
- Model queued, active, awaiting-clarification, completed, failed, interrupted, and cancelled outcomes. Treat running cancellation as a pending request until acknowledged. Final transition rules will be specified with the tool contracts.
- Persist acknowledged writes before reporting success. Preserve interrupted work across service restarts and require explicit resumption.
- Use short bounded receive calls during active agent turns. Trial waiting sessions last up to ten minutes. Determine actual call limits during integration testing.
- Review all uncommitted changes, including new files, and permit surrounding-code inspection. Record the reviewed input and flag detected changes during review. Choose the change-identification mechanism during implementation.
- Initial worker instructions permit reading files, inspecting existing test results, and running shell commands that only inspect the project. Commands that affect the repository and file edits require separately authorized tasks. The bridge coordinates assignments and detects end-state file changes, but cannot prevent edits or detect transient changes reverted before completion.
- Reports contain a summary, findings with file locations, checks performed, and unverified areas.
- Start and stop the bridge explicitly. Provide operational instructions once commands have been implemented and tested.
- After pilot acceptance and a separate design confirmation, add an A2A adapter over the same task workflow and persistent store. Publish an Agent Card and support discovery, submission, status updates, and result retrieval. Freebuff continues using MCP.
- Implementation language, MCP SDK, exact database schema, tool contracts, and A2A version remain to be selected and verified during their respective phases.

## Testing Decisions

- Test observable behavior through the public MCP tool boundary, supplemented by actual Codex and Freebuff runs. The user explicitly confirmed this test boundary.
- Cover the bridge's queue, task lifecycle, clarification, cancellation, result retrieval, and persistence through the same public interface. Prefer tests that assert externally visible outcomes over internal table or function details.
- Test two assignments completing in order with correctly correlated reports. Include retried requests and competing receive calls when implementing assignment acquisition.
- Restart the service between acknowledged operations and verify persisted history through public tools. Verify that interrupted work requires explicit resumption.
- In a disposable review project, verify the selected project, inclusion of uncommitted and new files, useful review output, and preservation of project files.
- Exercise clarification and cancellation through both participants. Confirm a running task is only reported cancelled after acknowledgement.
- Run the full chat-to-terminal-to-chat exchange with installed clients. Send a second task after a waiting interval. Record early exits, timeout behavior, and any manual intervention.
- There is no existing code or test suite in the empty repository, so there is no prior testing seam to reuse.
- For the later A2A phase, use an A2A client to exercise discovery, submission, status, and result retrieval against the same review workflow.

## Out of Scope

The MCP pilot excludes autonomous editing, commands that affect the repository, concurrent Freebuff assignments, remote hosting, unattended startup, guaranteed wake-up of an idle agent turn, and multiple projects within one session. A2A implementation follows successful MCP validation and separate design confirmation.

## Further Notes

The installed clients advertise local HTTP MCP support. Runtime testing must verify Freebuff's actual tool deadlines, continued waiting behavior, and availability of newly configured bridge tools in Codex desktop.

The implementation should preserve the distinction between saved task state and an agent actively running. A queued task can remain available while its intended recipient is offline.

The user approved the workflow, architecture, review scope, persistence expectations, manual startup, acceptance scenarios, and staged A2A goal during planning. The initial repository commit captures planning only.
