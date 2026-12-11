# CLO-761: Stage 4 local Git and worktree slice: independent review

Date: 2026-12-11. Revision `d8827dcd3` plus the uncommitted slice. Reviewer: Clowdy thread. No app restart, live host, commit or PR.

## Verdict

One confirmed defect, fixed: a worktree removal could report failure at about 85 s while the native daemon (up to 5 min) went on and finished. Everything else in the scope held up on reading and on the focused tests.

## Defect fixed: command deadline shorter than a native removal

Chain before the fix (native `REMOVE_TIMEOUT_MS` = 300 s, `workspaceRemoval.ts`):

| Hop | Budget | Where |
| --- | --- | --- |
| Renderer `POST /v1/commands` | none (class `control`, no scheduler timeout); `command()` makes up to 3 attempts with the same `requestId` | `requestScheduler.ts`, `httpTransport.ts` |
| Main loopback relay | 75 s + 10 s = 85 s, then abort, 502 | `workspaceConnection.ts` |
| Backend session | 75 s + 5 s = 80 s, then `conflict` "machine did not answer" | `sessions.ts` |
| Worker loopback call | 75 s, then abort | `worker/workspace.ts` |
| Native command | up to 300 s; keeps going after the request is cancelled | `commands/workspace.ts` |

The client therefore saw a failure at 80 to 85 s. The renderer then retried; each retry attached to the native in-flight run by `requestId` (`commands/index.ts`, `running`) and timed out again, so no second removal ran, but the user was told it failed and the final success was never delivered.

Fix (`packages/protocol/src/backendWorkspace.ts`): `workspace-command` has its own 330 s deadline (5 min native limit plus margin). The route cannot tell a removal from another command before the body is read, so all commands share it. All three peers derive their budgets from `backendWorkspaceDeadlineMs`, so main waits 340 s, backend 335 s, worker 330 s, in that order, and native gives up first.

Second defect found while tracing: the backend sets the connection idle limit to deadline + 15 s in seconds, and Bun's `server.timeout` accepts at most 255 s. 345 s would have made every command request fail. `sessions.ts` now passes 0 (no idle limit; the request's own deadline still ends it) when the value exceeds 255.

No unintended retry: the renderer's 3 attempts are the only retry, share one `requestId`, and the native `flights`/`commandResult` replay returns the first result. The backend, main and worker do not retry. A native removal whose client gives up is not cancelled (native semantics).

Test added: `backendWorkspace.test.ts` "waits for a command longer than the 5 minute native worktree removal".

## Reviewed, no defect

- **Typed admission and finite scope:** each Git write is a fixed route and method with a strict body, checked on backend and worker; origin deletion, push, fetch, merge, `amend`, traversal paths and oversize lists are refused (218 protocol tests).
- **Native results and confirmations:** no new prompt added; dirty-tree refusal, `dirtyPolicy`, `discard`, tip pinning (`localCommit`, `expectedBranch`) and `requestId` replay are native and pass through (disposable-repository tests).
- **Linked projects:** `machineRefusal` on the nine write routes, `localWorkspaceCommand` for `workspace.*` including `expectedChatIds` routed-chat checks. The `x-clowdy-machine-workspace` header is set only by the worker's own call; client headers are not forwarded except `if-match`, `if-none-match`, `last-event-id`.
- **Negotiated versions:** new operations are in the live-operation list, so an older peer does not offer them and the backend refuses them.
- **Member and revocation:** the session layer is shared with the already tested operations; not re-run here with a member during a write (limitation below).
- **Data ownership:** writes act as the machine OS account on projects no backend links; linked projects stay with the backend identity.

## Checks (macOS, Bun 1.4.4)

- `bunx vitest run src/backendWorkspace.test.ts` (packages/protocol): 219 passed.
- `bun test` of `backend-workspace-git`, `-operations`, `-sessions`, `-actions` (apps/daemon, `--timeout 30000`): 37 passed, 0 failed, 79 s.
- `bunx vitest run src/main/backends/workspaceConnection.test.ts` (apps/desktop): 23 passed.
- `bun run typecheck`: protocol clean; daemon 18 errors, the recorded baseline in `browser-electron.test.ts` and similar, none in touched files.
- `bunx biome check` on the 8 touched files: clean.

## Native baseline hangs (not part of this slice)

`glab` in `branch-delete`'s `finally` (`pullRequests.forget` awaits `GitLabHosts.refresh`, which runs the machine's `glab`) and `git/fetch` in a `git-switch` native test hang here; both pre-date this slice (evidence file). They are not caused by the new routes. Narrow fixes: bound the `glab` refresh with a timeout (about 5 s) and run it detached from the delete response; give the native test harness an injected `Glab` and an offline fetch. Not applied: they live in native, network-adjacent code and the brief excludes network Git.

## Limitations

- Not run: a granted non-owner member or a revocation during a write, Electron or packaged worker, Windows paths, signing keys and hooks through the session, a real 5 min removal (the 330 s budget is derived by reading, not waited out).
- A user-cancelled request still lets a started native write finish; the response is simply not delivered.
- All commands now wait up to 330 s before the relay reports "machine did not answer", so a hung non-removal command fails later than before.
