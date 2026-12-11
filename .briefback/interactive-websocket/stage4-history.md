# Stage 4 history recovery

CLO-746, based on integrated revision 62271e511; uncommitted shared-checkout work. Parent owns integration and independent review.

## Contract

`GET /v1/runs/:id/items?history=page` adds an opaque per-run `cursor` and `eventCursor`, captured in the same database snapshot as the items. Existing array reads (including `after`) stay unchanged for CLI and other HTTP clients.

`GET /v1/runs/:id/items?history=changes&cursor=...` returns `HistoryChanges`: ordered `changes` (`{item}` or `{fromSeq}`), the next `cursor`, and `more`. A recovery resolves the entire retained interval (at most 10,000 revisions), coalesces repeated upserts by item ID, and returns one atomic snapshot with `more=false` and a transactional feed `eventCursor` watermark. The delta payload is limited to 8 MiB UTF-8 JSON; exceeding it returns 503 without a reset. There is no continuation loop or moving head to chase. Item changes resolve the current surviving row and its current capability flags; upserts whose items have since been deleted are omitted. Truncations remain in order, so reused sequence numbers cannot resurrect removed items.

A missing, malformed, foreign, ahead or expired cursor returns HTTP 200 with `reset` containing an atomic complete snapshot, no changes, and its new cursor. This is explicit recovery, not an older-daemon fallback. A valid cursor never selects full history. The desktop retains loaded rows and the older-page boundary through incremental recovery. Explicit full-history requests for reveal and handoff use the same endpoint without a cursor.

History responses carry a feed watermark because RootStore's metadata snapshot precedes history recovery. Replayed feed events at or below that watermark cannot overwrite the recovered stream. Intervening events above it replay in arrival order; generations reject superseded responses and abort cancels superseded reads.

## Persistence and migration

Migration 60 adds `history_state` and `history_changes`; it does not rewrite or delete existing stream items. The normal database migration backup runs before upgrading an existing file. Each run receives a random epoch on its first history read or published history change. Revisions increment within the same write transaction as the state change and emitted event. Rollback rolls back the journal too. The cursor also binds the current capability projection (forkable or read-only), so changing engine capabilities invalidates the old projection rather than retaining stale edit/fork flags. Epochs and revisions survive daemon restart; a fresh database or recreated scope cannot accept an unrelated cursor.

Only the last 10,000 revisions per run are retained. Entries store item identifiers or truncation boundaries, not transcript bodies. Once a cursor is older than that horizon, recovery requires the complete snapshot. Deleting a run cascades its journal and state. Existing history predating migration is read normally; its first cursor starts at revision zero. Nothing attempts to reconstruct past changes before that cursor.

Incremental recovery has an 8 MiB payload bound. A genuine cursor reset or explicit full-history read can still contain the complete history, as required to preserve access to existing data; existing transport response-size handling remains relevant. During any history read, each intervening-feed queue is bounded to 1,024 changes and 8 MiB serialized UTF-8. Repeated updates of the same item coalesce; cuts remain ordered. Overflow clears the bounded queue, aborts the read, leaves the cached rows/cursor unchanged and reports failed recovery, so RootStore cannot mark it synchronized. A partial response with `more=true` also fails explicitly rather than triggering further fetches. No persistent renderer cache or arbitrary mutation replay was added.

## Verification

Checked at base `62271e511b6268bc14c6cfef2e545d99a8337197` plus the uncommitted history changes listed below; unrelated web and fixture changes were present concurrently.

- `clowdy with-lock tests -- bun test apps/daemon/test/http.test.ts apps/daemon/test/edit.test.ts apps/daemon/test/rewind.test.ts --timeout 20000`: 85 passed, 0 failed, exit 0. The HTTP suite starts actual daemons with disposable data, and checks update/truncate/sequence reuse, restart cursor continuity, foreign cursor reset, bounded atomic coalescing, the 10,000-revision expiry horizon and migration from version 59 without losing history. Existing edit/rewind and decision-card paging checks also passed. The initial new HTTP cursor test ran red before implementation because changes were absent.
- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/renderer/stores/StreamStore.test.ts src/renderer/stores/RootStore.test.ts src/renderer/daemon/httpTransport.test.ts`: 98 passed, exit 0. Added recovery tests check pagination-boundary retention, covered feed replay, live events above the watermark and failure retry using the original cursor. Existing history race/generation tests remain passing. The closest prior tests covered full reload or older-page races rather than retained-cursor resync; the new cases exercise that distinct public behavior.
- `bunx tsc -p apps/desktop --noEmit` and `bunx tsc -p packages/protocol --noEmit`: exit 0. `bunx tsc -p apps/daemon --noEmit`: exit 1 only for the seven existing errors in `test/browser-electron.test.ts` lines 131–146.
- Scoped `bunx biome check` on all twelve changed source/test files: exit 0.

Owned changes: daemon `src/db/migrations.ts`, `src/domain/items.ts`, `src/http/routes.ts`, `src/store.ts`, `test/http.test.ts`; desktop renderer `daemon/transport.ts`, history methods/tests in `daemon/httpTransport.ts` and `daemon/httpTransport.test.ts`, `stores/StreamStore.ts`, `stores/StreamStore.test.ts`, `stores/RootStore.ts`; protocol `src/api.ts`.

No live application/data, full suite, commit or push. Parent owns independent integrated review and the latency fixture. No Electron scroll/layout, real remote/SSH/relay recovery, Windows or packaged-client exercise was performed here. The renderer recovery tests use the transport seam; actual-daemon recovery here exercises the HTTP contract, not a complete Electron-to-daemon recovery flow.

## Review follow-up: bounded recovery

The original multi-page recovery retained all deltas and could chase a continuously advancing head. Replaced it with the single atomic bounded delta described above. Final follow-up checks: 31 daemon HTTP tests passed (exit 0), including explicit oversized-delta refusal and a frozen snapshot followed by concurrent newer changes; 102 desktop tests passed (exit 0), including a nonterminating continuation refusal, repeated large feed updates, and independent count/byte queue overflow. Desktop types passed; daemon types still report only the seven known browser-electron errors. These supersede the earlier batching behavior and checks above. Parent independent review remains required. No commit/push/live data/full suite.
