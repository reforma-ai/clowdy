# Independent main workspace registry evidence

Implemented on 2026-12-11 against `2aac086b01647ad1e7c354f3971db8891c05bb70`, with uncommitted changes to the two files listed below. Concurrent plan and security-document changes belong to other work and were left alone.

## Result and contract

`BackendService.createWorkspaceContext()` returns a main-only handle with `open(selection, status?, requiredOperations?)` and `stop()`. Each handle has an opaque symbol key. Reopening replaces only that handle's adapter; stopping it releases its registry entries. Two handles can independently use the same backend and machine, or different machines, with separate loopback addresses and tokens.

The legacy `openWorkspace` retains one default adapter per backend. Reopening it replaces that default adapter without closing independent handles. `stopWorkspace(connectionId)` remains connection-wide: it invalidates pending opens and stops all registered adapters for that backend. Disposal includes pending contexts. Existing credential mutation, disconnect, removal, sign-out and refresh paths still use the connection-wide stop and its existing three-second cleanup bound.

A per-context generation prevents a superseded open from publishing an adapter. Connection-wide epochs and credential mutation guards still reject stale resolution after sign-out or refresh. Existing account/backend identity checks, saved-target checks and secret checks remain in the resolution path. Status callbacks require both the current connection epoch and the current adapter. No renderer, IPC, worker, protocol, route, destination or credential exposure was added. A context is lifecycle isolation only: it does not represent or grant a chat authorization scope. Future authority work must supply that contract separately.

## Verification

All commands ran in this worktree on macOS using Bun and the existing desktop Vitest configuration. Fixture tests use real HTTP backend fixtures and loopback WorkspaceConnection adapters.

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/workspaceService.test.ts src/main/backends/service.test.ts src/main/backends/workspaceConnection.test.ts`: exit 0, 105 tests passed across three files; final run 17.31 seconds
- `bun run --cwd apps/desktop typecheck`: exit 0, including desktop scripts
- `bun run --cwd apps/desktop lint`: exit 0; four informational pre-existing unnecessary-regex-escape findings in `scripts/fixtures/browser-observation/check.cjs`
- `bunx biome check apps/desktop/src/main/backends/service.ts apps/desktop/src/main/backends/workspaceService.test.ts`: exit 0 after final test edits

New fixture scenarios cover parallel machines, separate same-machine contexts, legacy replacement coexistence, stop one/all, same-handle replacement during identity resolution, sign-out/removal with multiple contexts and an in-flight open, and disposal. Existing refresh tests were extended to assert closure of independent handles. The hung-identity removal fixture now includes an active sibling and an independent pending open, proving removal completes before that identity response resumes. Existing identity, malformed selection, stale legacy open and credential tests remain green.

Closest prior tests covered legacy replacement, legacy stopped opens and single-adapter mutations. Independent-handle concurrency requires distinct tests because it introduces simultaneous consumers and must prove siblings remain usable through HTTP reads.

Self-review traced every existing connection-wide stop call, checked pending registration before awaits, generation checks after async credential/identity reads, stale failure cleanup and synchronous address withdrawal. No independent reviewer was used for this slice.

## Tested file hashes (SHA-256)

- `apps/desktop/src/main/backends/service.ts`: `f67c8cd755e934810f65cdc64d02d24810525c13de486fa200be3f508e62bfb4`
- `apps/desktop/src/main/backends/workspaceService.test.ts`: `5574b4e31061515ca799e2c54382a1ca1a1b318ba15815d588a998e372367c02`

## Limits

No full suite, live host, Electron session, restart, commit or pull request was run or created. This prerequisite does not implement chat selection, chat-bound worktree routing, scoped authorization or renderer panel routing. Same-machine contexts demonstrate independent adapters only, not separate authorization scopes. Handles must be stopped by their main-process consumers when unused; no idle eviction policy was introduced. Backend cleanup remains best-effort after the existing bounded credential-mutation wait.
