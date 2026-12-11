# Stage 3 history results

Implemented in the shared worktree, uncommitted by instruction. Base HEAD at the final check was 43ee0c22012ee1b7c7732fb1c61ab1c39235e251; concurrent unrelated backend/web edits are outside this report.

## Behavior

- Run items accept opt-in `history=page` and exclusive `before`. Each page selects the latest 200 rows below that boundary using descending sequence order and returns ascending items plus an older boundary when another row exists. Latest pages also include older open approvals and unanswered nonterminal questions. This exception deliberately allows more than 200 rows when unresolved decisions require it.
- Existing item requests and older clients retain their array response. New HTTP transport accepts legacy arrays when an older daemon ignores the opt-in query. Fixture/other transports without the optional page method retain full loading.
- RunStream opens with a page and retains its existing cache-first reopen behavior. Feed-loss recovery still replaces from a complete snapshot: there is no trustworthy history change cursor. No forward sequence query is used for reconciliation.
- Older access is explicit in StreamView. The load retains a reading anchor; failures remain visible and retryable. Existing cached rows stay visible if recovery fails. Revealing an omitted message triggers full recovery; handoff checkpoint construction also recovers full history.
- Page responses merge by id and replay intervening upserts/truncations in order. Generation checks reject superseded responses. History/full reads accept abort signals; superseding recovery, eviction and root teardown cancel them. Disposed streams reset to idle so a render/effect revival can load again.
- Caches remain in the existing RootStore/transport scope and retained-stream limit. Root disposal now cancels and clears streams. No persistent cache or mutation replay was added.

## Observed checks

- Desktop focused Vitest: 184 tests passed across StreamStore, ConversationView, handoff, HttpTransport and StreamView before the final lifecycle regression. Subsequent StreamStore: 25 passed; HttpTransport: 39 passed. RootStore plus StreamStore: 55 passed before the final disposal-idle adjustment.
- Daemon `bun test apps/daemon/test/http.test.ts apps/daemon/test/rewind.test.ts --timeout 20000`: 42 passed, exit 0.
- Desktop TypeScript: exit 0. Scoped Biome: exit 0.
- Daemon TypeScript: exit 1 only at unchanged browser-electron.test.ts lines 131–146 (optional stdin/stdout and Bun stream unions).
- Isolated real daemon HTTP fixture: 450 synthetic ~4 KiB notes plus existing conversation and an old unresolved question. Full response 1,928,345 bytes; latest response 848,618 bytes (56% smaller). Following boundaries reconstructed every row. This is a byte comparison, not remote UI timing or the baseline Electron matrix.
- Independent read-only review found handoff omission, resolved-card overfetch, streaming pagination starvation and loading-stream revival defects; all were fixed. Focused handoff regression now starts from a truncated page and verifies the full checkpoint. Store regressions cover recovery with sequence reuse, page/truncation races, overlapping card updates and eviction revival.

## Remaining verification

No live application/data, full suite, commit or push. No real Electron scroll/layout check, remote SSH/relay navigation, restart/account-switch UI exercise or full baseline/candidate matrix. No change cursor/tombstones exist; safe full recovery remains necessary after feed loss. Pagination is bounded by row count, not body bytes; an individual large row or many unresolved cards can exceed a normal page. Metadata polling/coalescing is owned separately by the parent.
