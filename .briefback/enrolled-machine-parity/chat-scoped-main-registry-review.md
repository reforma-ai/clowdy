# Main workspace registry review

Reviewed the uncommitted main registry against revision `2aac086b01647ad1e7c354f3971db8891c05bb70` and the revised plan. The registry isolates adapter identity and invalidates stale opens using context versions and connection epochs; connection mutation and disposal retain connection-wide invalidation. Status callbacks are gated by the current adapter and epoch. This is a main-only lifecycle seam, not chat authorization or routing.

## Fix

A context stop previously waited for all cleanup on the backend, so a hung sibling blocked independent opens and stops. Track outstanding cleanup by context as well as connection: context operations wait for their own cleanup, repeated stops await that same cleanup, and connection-wide stops retain visibility of all outstanding cleanup. Added a distinct fixture scenario covering a paused release, sibling open, and repeated stop. The closest existing independence test did not exercise a pending backend release.

## Verification and limits

- `bun run --cwd apps/desktop lint`: exit 0, four informational existing regex warnings in the browser-observation fixture.
- `bunx biome check --write apps/desktop/src/main/backends/service.ts apps/desktop/src/main/backends/workspaceService.test.ts`: exit 0.
- `bun run --cwd apps/desktop typecheck`: exit 1, concurrent backend work currently has `apps/daemon/src/backend/workspace/sessions.ts:236` assigning `string | null` to `string`.
- Focused desktop tests could not start: `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/workspaceService.test.ts src/main/backends/service.test.ts src/main/backends/workspaceConnection.test.ts` returned exit 1 because another active run holds the test lock. Run after it releases; the new regression has not been verified.

The reviewed files are uncommitted and shared with concurrent work. No full suite, live host, app restart, commit or PR. No independent reviewer beyond this review.

## Parent integration

After the test lock was released, the same three focused desktop files passed: 106 tests in 17.44 seconds. Desktop typecheck, including scripts, passed on the shared checkout after the concurrent backend error was resolved. The new pending-sibling-cleanup regression is included. Scope remains main-only; no Electron or live-host check.
