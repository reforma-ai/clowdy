# Routed chat main binding review

## Assessment

The reviewed bridge checks the trusted sender before parsing IPC input, validates the saved account and selected machine through `BackendService`, checks the visible chat tuple, and returns a filtered binding and local adapter credentials. Each WebContents has its own context; replacement, navigation, renderer loss, destruction and connection invalidation stop it. The selection and asynchronous completion checks are straightforward; no broader refactor was warranted by the paths inspected.

No confirmed in-scope defect was found and no code was changed. This is not a complete security or integration sign-off: the backend and worker authorization and binding implementation were outside this review, and the real Electron and live host paths were not exercised. The bridge relies on the caller using a distinct request ID for every attempt and on the backend's machine and chat authorization remaining authoritative.

## Checks

On macOS in the shared worktree at `3ca42f77e`, with the uncommitted bridge files matching the SHA-256 values in `chat-scoped-main-binding-evidence.md`:

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/workspaceService.test.ts src/main/backends/ipc.test.ts src/main/ipc.test.ts`: exit 0, 99 tests passed in three files
- `bun run --cwd apps/desktop typecheck`: exit 0
- `bun run --cwd apps/desktop lint`: exit 0, four informational findings in an unrelated browser fixture

The tests use simulated WebContents events and a real HTTP fixture. They do not establish packaged Electron behavior, full combined worker-binding acceptance, actual grant revocation on a live host, or renderer integration. No full suite, restart, commit or PR was run.
