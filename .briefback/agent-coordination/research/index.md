# Agent coordination research

## Scope

Map the daemon's agent command path, caller identity, working directories, worktrees, and test surfaces for a short-lived notice board and command locks.

## Findings

- `apps/daemon/src/runs/tools.ts` creates tools for a run. Tool closures receive that `Run`, including its project and chat identity. Shell tools are exposed for every agent with a chat; task tools can alternatively be MCP tools. Child agents started by an external engine are not necessarily registered as distinct Clowdy runs, so their identities and access need an explicit check.
- `apps/daemon/src/runs/tool-kit.ts` validates each tool's arguments with Zod. `apps/daemon/src/engine/acp/bridge.ts` registers a random session credential, lists shell tools, executes calls and combines session and request abort signals. The session credential expires at session end.
- `apps/daemon/src/cli/shim.ts` installs the `clowdy` command using the daemon's Bun. The CLI runs in the calling shell's current directory, but `apps/daemon/src/cli/clowdy.ts` currently sends only the tool name and parsed arguments; the daemon does not receive the shell's actual cwd automatically. The CLI must capture and send it for the coordination commands. An MCP call has no equivalent verified caller cwd in this path.
- The CLI is a schema-driven two-level `group command` dispatcher. `apps/daemon/src/cli/args.ts` maps tool names such as `thread_spawn` and handles `--` as the end of options. A top-level `clowdy with-lock tests -- ...` that runs a local command requires an explicit CLI path rather than just registering an ordinary remote tool. The current CLI normally prints a single tool result, not a subprocess's inherited streams or exit status.
- `apps/daemon/src/domain/workspaces.ts` has `placeOf` and `pathKey` for canonical filesystem comparison, and several calls to Git `rev-parse --show-toplevel`; this distinguishes nested folders of one worktree from separate worktrees. `exclusive` in the same module serializes async work per store and key; it queues callers rather than reporting the current holder. `apps/daemon/src/git/state.ts` also resolves a Git top-level from a folder. A non-Git fallback and access scope require a defined rule.
- `apps/daemon/src/store.ts` already keeps nonpersistent data in memory (`promptSuggestions`) and runs synchronous SQLite transactions. A separate in-memory registry can discard coordination records at daemon restart without writing an event log. Concurrent acquire must be atomic at the shared daemon registry, rather than a read followed by a write from each CLI process.
- `apps/daemon/src/process/run.ts` handles subprocess groups and signals for daemon-launched commands; it is not the shell command wrapper. `runs/service.ts` distinguishes background work from completed runs. A CLI-local wrapper can preserve the caller's environment and stdio, but its ordinary completion, signal handling, cancellation and release need their own verification; no implementation was exercised here.

## Test surfaces

- `apps/daemon/test/cli-args.test.ts` tests `runCli` and argument handling with injected I/O; `apps/daemon/test/cli.test.ts` exercises the installed shim against a daemon.
- `apps/daemon/test/tools.test.ts` checks tool registration and bridge exposure; `apps/daemon/test/acp-runtime.test.ts` tests the ACP bridge, and `apps/daemon/test/bundle.test.ts` verifies the bundled CLI and shim.
- `apps/daemon/test/helpers.ts` supplies isolated daemon harnesses and fake engines. `apps/daemon/AGENTS.md` specifies `bun test <file> --timeout 20000` for focused daemon checks. The required integrated gate is in `GITFLOW.md`.

## Open questions and limits

- Confirm how built-in subagents inherit the CLI session credential and shell cwd across supported engines. This research did not run real providers.
- Decide the registry's scope when two projects refer to the same checkout, and the fallback for paths outside a Git worktree. The user requested normal coordination per worktree and exact sending cwd.
- The bridge's request cancellation and session lifetime matter if lock acquisition is held open as a request; this investigation did not test disconnect behavior. A detached command may outlive the wrapper, which the user excluded from initial scope.
- This is a static, focused source review. No product flow, Windows behavior, packaged build, or test suite was run.
