# Reusing the workflow sandbox for a browser REPL

Snapshot: 2026-12-04, source read at `74a32d724` plus `apps/daemon/src/workflows/*` of the same worktree. Question: the owner chose a Codex-style single JS tool for the browser and noted that the daemon already runs JavaScript for workflows. How much of that mechanism can the browser REPL reuse, and what differs. Read only; nothing was run, no test executed.

## Summary

- The workflow sandbox is a QuickJS WebAssembly instance per run (`apps/daemon/src/workflows/sandbox.ts`, 1266 lines): packages `quickjs-emscripten-core` and `@jitl/quickjs-singlefile-cjs-release-sync` are already daemon dependencies. It has no files, shell, network, `eval`, `Function` or `import`, a 32 MiB QuickJS heap, a 64 MiB wall on the whole WebAssembly memory, a 192 KiB stack, and a 1 s deadline for code that does not `await`. Engine creation costs about 10 ms (comment in the source).
- The hard parts are already solved there and are not workflow-specific: a memory wall that strings and buffers cannot pass (`createEngine`), a second-interrupt hard stop for scripts that swallow the interrupt in promises (`hardenInterrupt`), a poisoned-engine rule (an engine cut off mid-call is never touched again), error explanation with line numbers (`explain`, `lineOf`, `isNativeOverflow`), a JSON-only value bridge (`serialize` in `RUNTIME_SOURCE`), and an async host-call mechanism that hands the script a promise and settles it from the host (`launch`, `settleCall`, `pump`).
- Everything else in that file is workflow-specific: the scheduler (agent call counter, concurrency), `phase`, `budget`, `workflow()`, `parallel`/`pipeline`, replay determinism (`Date`, `Math.random`, `WeakRef` are refused so a replay matches), and one run per engine. `Execution` is a class of about 550 lines that mixes both kinds.
- So the browser REPL should reuse the engine layer, not call `executeWorkflow`. Extract the generic part (engine, limits, interrupt hardening, error mapping, value bridge, host-call launcher) into a module both use, keep the workflow behaviour unchanged, and gate the extraction with the existing `test/workflows-sandbox.test.ts` (and `workflow-service.test.ts`). This is a refactor of code another feature owns: do it as its own stage with the workflow tests as the only judge, never mixed with browser work.

## What the browser REPL needs that workflows do not

| Need | Workflow sandbox | Browser REPL |
| --- | --- | --- |
| Lifetime | One engine per run, ends when the script returns | Many short calls per chat. Either a fresh engine per call (about 10 ms, no shared variables) or one context kept for the lease so variables and helper functions survive between calls, as the Codex REPL does. If an engine is poisoned, drop it, make a new one and tell the model the REPL was reset |
| Host functions | `agent`, `workflow`, `log`, `phase`, `budget`: few, slow (minutes) | `tab.click`, `typeText`, `getAXState`, `screenshot`, `goto`, `wait`, `requestUserTakeover`: many, fast (milliseconds), each one a round trip daemon to desktop over the lease WebSocket |
| Limits | Max agent calls per run, concurrency | Max host actions per call (for example 200), a wall time per call below the provider's MCP timeout (Codex's default is 60 s, `clowdy-seams.md` 3.5), cancellation by Stop and by run abort, one action at a time per lease |
| Determinism | Required (replay) | Not required. `Date` and `Math.random` may stay, but `eval` and `Function` stay refused. Timers do not exist in QuickJS: `wait(ms)` is a host function |
| Results | One JSON value at the end, up to 1 MiB, durable | Text for the model: the returned value and logged lines, clipped (a size cap and a truncation notice). An image result needs a side channel (`withResultImage` in `apps/daemon/src/engine/tool-result.ts`) |
| Failure text | `The workflow ...` messages written for a workflow author | Messages written for a model mid-task (stale index, blocked origin, paused by the user) |
| Persistence | Journal of calls for replay after a daemon restart | None: a restart ends the lease anyway |

## Hazards to carry over

- The engine runs on the daemon's own thread: a script that spins must be cut off, which is exactly what `hardenInterrupt` and `SandboxHardStop` exist for. A browser REPL written without them can freeze the whole daemon. Do not rewrite this part.
- Every host function that touches the page must go through the existing broker (lease, run and chat binding, `actionId` fence, delivery guard). The sandbox never gets a page handle, an origin check, a token or a socket.
- The stack and memory numbers in `SANDBOX_LIMITS` were measured on Bun 1.4 on macOS (comment at the top of `sandbox.ts`). A larger limit or a different engine variant needs the same measurement again.
- The model reads a manual once (first result) and may then write long scripts: bound the script size and the output size, and count both.

## Open questions

1. Persistent context or fresh engine per call? Persistent matches Codex and saves tokens on helper code, but needs an idle timeout, a reset rule and a memory budget per chat. Fresh is simpler and safer. Recommendation: build the engine layer so either works; ship persistent only if a measured workload shows the model reuses variables.
2. Where does the module live after extraction (`apps/daemon/src/sandbox/`)? The workflow files import from it; check `apps/daemon/AGENTS.md` (workflow section, line 251) and update it.
3. Does a daemon bundle (OTA) include the QuickJS WebAssembly as a string? The source comment says yes ("the WASM is a string inside the package"); the OTA bundle build was not checked.

## Relevant files

- `apps/daemon/src/workflows/sandbox.ts`: `SANDBOX_LIMITS`, `createEngine`, `hardenInterrupt`, `narrow`, `Execution` (`boot`, `defineHost`, `launch`, `thrown`, `explain`), `RUNTIME_SOURCE`.
- `apps/daemon/src/workflows/calls.ts`, `host.ts`, `service.ts`: workflow-only plumbing (not reused).
- `apps/daemon/test/workflows-sandbox.test.ts`: the guard for the extraction.
- `apps/daemon/package.json`: `quickjs-emscripten-core` 0.32.0, `@jitl/quickjs-singlefile-cjs-release-sync` 0.32.0.
- `apps/daemon/AGENTS.md` (workflow section): the contract and limits as documented.

## Assumptions and limits

- Read only. I did not run the workflow tests, measure the engine start time, or check how `Execution.pump` drains jobs under a high host-call rate.
- The line counts and the limits are from the source at this snapshot; `AGENTS.md` and the code agree on the numbers read here.
