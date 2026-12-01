# Clowdy session CLI presentation: research

## Question and scope

Which agent-facing Clowdy commands may appear as shell calls, what data do they expose, and what limits apply to rendering them as activities? This is a source and help inventory, not an implementation plan or a usage-frequency measurement.

## Summary

The running session listed 24 commands: 12 task, 7 thread and 5 chat operations. The checkout also defines conditional `worktree name`; the newer `origin/next` adds 6 workflow commands, giving 31 possible session CLI operations across those sources. The available commands vary by session, agent channel and chat state, so a single help snapshot is not the complete catalog. Workflow worker `workflow_result` and `ask_user` are tools, not CLI commands.

A shell call may hold quoted text, file or stdin content, pipes or multiple operations. The terminal output is not reliably a single successful JSON object. The renderer currently treats these calls as generic shell commands. A future view needs a safe fallback when the shell expression or output cannot be identified with confidence.

## Topic

- [Command inventory and presentation constraints](command-inventory.md)

## Important sources

- `apps/daemon/src/runs/tools.ts` and `task-tools.ts`, `thread-tools.ts`, `chat-tools.ts`, `worktree-tools.ts` — session availability and tool definitions.
- `apps/daemon/src/cli/clowdy.ts`, `args.ts`, `shim.ts` and `apps/daemon/src/engine/acp/bridge.ts` — shell entry, arguments and bridge.
- `apps/desktop/src/renderer/stream/toolView.ts` and `ToolCard.tsx` — current generic command presentation.
- `origin/next:apps/daemon/src/runs/workflow-tools.ts` and `worker-tools.ts` — newer workflow definitions.

## Limits and open questions

Inspected checkout at `cc7ded96a2caeb08b2fb03224a65c449c0311667`, local `origin/next` at `3718d2a2a68462ffea9a689059cbf9d3f3072b88`, and the current running session's help on 2026-12-01. The runtime help does not show the newer workflow commands; no conclusion is made about deployment or release. No live provider events, frequency data, renderer interaction, or every possible flag and response shape were tested. The separate repository maintenance `./clowdy` CLI was not inventoried as an agent session CLI.
