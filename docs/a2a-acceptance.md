# Local A2A acceptance

## Isolated live setup

Run the branch's bridge on a separate loopback port with a disposable Git project and a fresh SQLite database outside that project. Load the existing private coordinator and worker credentials into the bridge environment. Keep the pilot bridge on port 3999 available.

Add a project-level `.agents/mcp.json` entry with a distinct server name and the isolated bridge's `/mcp` URL. Set its Authorization header to `$BRIDGE_WORKER_AUTHORIZATION`, then launch a fresh Freebuff CLI session with that variable set and `--cwd` pointing to the disposable project. Give Freebuff the exact canonical project path in its waiting instruction and tell it to confirm that path as worker. Keep the MCP config outside the review input, either by excluding `.agents/` in the disposable repository or by storing it outside the project.

Use an independent HTTP+JSON A2A client to fetch `/.well-known/agent-card.json`, submit a review with `POST /message:send`, and poll `GET /tasks/{id}`. Send the coordinator bearer credential and `A2A-Version: 1.0` on task requests. After Freebuff completes through MCP, retrieve the same task through coordinator MCP `get_task` and compare IDs and complete reports. Inspect Git status and file hashes in the disposable project.

## Observed run, 2026-12-13

- The isolated bridge ran from branch `a2a-local-review` on `127.0.0.1:3998` against a disposable project under `/private/tmp`. The existing pilot bridge continued listening on port 3999.
- The independent A2A client discovered the `review` skill and submitted task `710abf98-7555-4d73-ba6b-942d4cb1022f`. The task began as `TASK_STATE_SUBMITTED`.
- Freebuff's first project confirmation used an unrelated path. The worker was given the disposable project's exact canonical path and confirmed it before claiming the queued task. The task then moved to `TASK_STATE_WORKING` and `TASK_STATE_COMPLETED`.
- The project contained a modified `math.js` that changed addition to subtraction and an untracked `new.js`. Freebuff reported the arithmetic regression at `math.js:1` and accounted for both files.
- The A2A artifact's structured data matched the complete result returned by coordinator MCP `get_task` for the same task ID. The report recorded `changed_during_review: false`.
- Final Git status was `M math.js` and `?? new.js`. The final SHA-256 hashes of both files matched the hashes captured when Freebuff claimed the task.

This run verifies discovery, A2A submission and polling, installed Freebuff pickup and completion through MCP, report correlation across interfaces, and preservation of the reviewed files at completion. The bridge's snapshot comparison does not detect transient changes reverted before completion.
