# Freebuff Connect

Connect Codex and a terminal-based Freebuff agent through a local MCP task bridge, then extend the validated workflow with an A2A interface.

## Project status

Planning baseline. The workflow and test boundaries are confirmed. Implementation is the next phase. Runtime commands will be documented when they are implemented and verified.

## Intended workflow

1. Start the local bridge and Freebuff manually.
2. Select one local project and instruct Freebuff to wait for work.
3. Ask Codex to assign a review of that project's uncommitted changes.
4. Freebuff receives the assignment, reads the code, and returns a structured report.
5. Codex gathers the findings and presents them in the originating chat.

The bridge will use MCP over local HTTP and SQLite for persistent tasks, replies, and status history. Freebuff will process one task at a time. The first pilot permits reading files and existing test results. Editing and executing project commands require separately authorized tasks.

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
