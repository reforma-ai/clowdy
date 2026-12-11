# Dirty discard and local branch deletion

Task: CLO-761. Reviewed at `7b51f100b` with the 13 backend, worker, protocol, native and fixture paths in the working diff. This slice extends the clean flow integrated at `8ed444701`. Origin deletion is a separate following slice and is not implemented or tested here.

## Contract

The negotiated `chat-worktree-removal-options-preview` operation serves `POST .../worktree/removal-options-preview {expectedPlace}`. The existing clean preview remains compatible. Ready previews add `choices:{discardRequired,deleteBranch?:{name,commit}}`; the backend holds the exact content digest and local ref. The confirmation endpoint accepts `discard?:true` and `deleteBranch?:true` only for a token that attested those choices. Dirty contents require explicit discard. Legacy clean tokens cannot authorize either new choice.

Options are persisted in the operation and native journal (migration 64). Worker polling and actions carry `x-clowdy-worktree-removal-version:2`; old workers neither receive nor admit option-bearing operations. Exact initiating session, credential, peer, grants and every affected chat remain checked at admission. A revoked queued grant refuses before discard or ref deletion.

The raw SHA-256 confirmation covers files, ignored files, symlink target bytes without following links, staged index state, HEAD, branch, file identity and stable scan stamps. It refuses scans above 128 MiB, 25,000 entries or 15 seconds. These bounds can make extended options unavailable for large trees. The native serialized removal checks the pin before workflow effects and again immediately before dispatching Git, with a synchronous final admission validator after asynchronous checks.

Local branch deletion reuses native occupancy checks and exact-tip compare-and-delete. The journal checkpoints `deleting` before the ref effect and `deleted` after success. Status distinguishes `not-requested`, `pending`, `deleting`, `deleted`, `not-attempted`, `failed` and `uncertain`. Metadata recovery never replays branch deletion; it reports `not-attempted` with a warning. A crashed branch marker remains uncertain even when a ref is absent or later recreated. Uncertain operations retain reservations for reconciliation. Failure after tree/chat disposition preserves the positive disposition outcome and reports a branch warning rather than claiming branch deletion.

## Review and checks

The combined critical lifecycle review traced strict preview/confirmation parsing, old-worker refusal, session and participant admission, native content/ref pins, CAS deletion, disposition transactions and journal reconciliation. No remaining defect was found in this local-options scope. The grouped daemon check used only disposable repositories, backends and daemon fixtures:

```sh
# apps/daemon
bun test ./test/backend-worktree-removal-foundation.test.ts ./test/backend-worker-worktree-removals.test.ts ./test/worktree-removal-journal.test.ts --timeout 20000
# packages/protocol
bun run test src/backendWorkspace.test.ts
```

Daemon: exit 0, **50 tests, 358 assertions**. Protocol: exit 0, **226 tests**. Scoped Biome over all 13 changed source/test paths: exit 0. `git diff --check`: exit 0.

The first protocol run found a pre-existing canonical-order failure: `chat-preview-http` preceded the base operation spread, although the contract and existing test require the base prefix unchanged. Moved it after the base spread without changing operation membership or authority; the focused protocol file then passed all 226 tests. The native `GitRead.stdout` narrowing error reported by the writer was fixed before the grouped check. Writer typechecking reported only existing Electron/desktop ambient errors beyond that fix; no full typecheck pass is claimed here.

Coverage includes dirty archive/keep-branch and delete/delete-branch, changed bytes with unchanged status, ignored/index/symlink pins, queued revocation, old clean token denial and old worker hiding/admission denial, stale branch tip refusal, branch occupancy after disposition, interrupted deletion markers, replacement directory preservation and truthful metadata recovery without replay.

No Electron, full suite, live removals, app restart, desktop edits, staging, commit or PR were performed in this review. Existing ambiguous removal outcomes and expired-session recovery restrictions remain unchanged. Remote origin deletion has no authorization or credential fallback in this slice.
