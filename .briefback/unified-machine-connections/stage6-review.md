# Stage 6 independent review

Assessment: failed, at least 2 unresolved defects; review incomplete. Candidate is 89e4ea211 plus the uncommitted and untracked Stage 6 files in this checkout. No live host, app restart, full suite, or commit.

## Findings

1. `apps/desktop/src/main/backends/service.ts:227` and `:310`: edit and remove are not serialized. An edit can retain `existing`, wait on identity or username, then save credentials and the old record after removal has completed, resurrecting a removed connection. Sign-out and requests also require a complete generation and serialization audit before claiming lifecycle safety.
2. `apps/desktop/src/main/backends/service.ts:275`: editing saves the replacement secret before saving the connection. If the store write fails, the old connection remains but its durable secret has been overwritten, while the in-memory token can still be old. Restore the previous secret or introduce an atomic recovery strategy and test the failure path.

Fixed: `apps/desktop/src/main/backends/ssh.ts:114` now closes a failed startup only if its entry is still current. Previously a cancelled older startup could close a newer tunnel for the same id when its readiness loop failed. This narrow fix does not settle all lifecycle races; no dedicated concurrency fixture was added.

The existing direct key scan cannot bootstrap a jump-only host. A safe proxied discovery design and acceptance remain open; do not weaken host verification or claim jump-only first contact support. This review did not establish that a narrow safe fix is available.

## Checks

On macOS, in the shared worktree, before the one-line fix:

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends src/main/remote/ssh.test.ts src/main/remote/trust.test.ts src/renderer/features/backends`: exit 0, 20 files, 317 tests
- `clowdy with-lock types -- bun run --cwd apps/desktop typecheck`: exit 0
- `bunx biome check` on the 12 changed TypeScript files named in stage6-implementation.md: exit 0

After the fix:

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/ssh.test.ts`: exit 0, 7 tests
- `bunx biome check apps/desktop/src/main/backends/ssh.ts`: exit 0

The full focused suite and typecheck predate the one-line fix. The hostile concurrency cases, all callers and trust/config paths have not been fully traced or tested. No live OpenSSH, Electron, packaged, Windows, or multi-account acceptance was performed. Parent must complete review and verification before recording final evidence. CLO-688 is not Done.

## Continued review

The metadata-save failure path now attempts to restore the prior durable secret in `apps/desktop/src/main/backends/service.ts`; restoration failure is logged. This mitigation has no failure-path fixture yet and is not considered verified. The edit/remove race and the broader mutation/request lifecycle audit remain unresolved. The requested stale-startup concurrency fixture and ProxyJump UI clarification also remain outstanding. The independent review remains incomplete and failed.

After this change, focused desktop suite: exit 0, 20 files and 317 tests; locked desktop typecheck: exit 0. Scoped Biome initially failed on formatting, then passed after formatting (exit 0, 12 files). These checks do not exercise the missing hostile cases.
