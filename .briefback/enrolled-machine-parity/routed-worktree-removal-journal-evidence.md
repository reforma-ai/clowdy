# Routed worktree removal journal

Task: CLO-760. Base: `43e246a25`. This is an internal lifecycle slice; no client removal route, negotiated capability, or renderer change is included.

## Authority and worker contract

The existing durable reservation records the initiating user, exact participant set, canonical machine and authority snapshots. The enrolled worker independently attests the complete native descendant closure and every exact backend chat link. Backend admission reconstructs the recorded initiating principal and runs the existing per-participant authorization and snapshot checks. A worker cannot select another initiating user.

Worker endpoints use the existing membership bearer and backend protocol header. They accept no destinations or native commands:

| Request | Body/result |
| --- | --- |
| `GET /v1/worker/worktree-removals` | `{operations}` containing reserved/started operations for this enrolled machine |
| `POST /v1/worker/worktree-removals/:id/admit` | `{participants}` exact native-attested set; returns operation |
| `POST .../:id/refuse` | `{error?}`; releases only a reserved operation |
| `POST .../:id/progress` | `{journalId,fingerprint,phase:'tree-removed'|'local-disposed',error?}` |
| `POST .../:id/finalize` | `{journalId,fingerprint,treeRemoved:true,localDispositionComplete:true,branchDeleted:boolean,error?}` |

Bodies are strict and bounded. Admission is one-shot. Credentials are authenticated again after asynchronous body reading. Finalization remains available to the correct enrolled worker after the initiating user's grant is revoked, because it records an already-admitted outcome rather than authorizing new effects.

## Native scope

The executor reuses native worktree removal, idle-session and active-run checks, workflow cancellation, exact chat-set checks, Git membership/dirty/primary/locked safeguards, and archive/delete disposition. This first execution slice removes a clean worktree and retains its branch. It does not enable dirty discard or branch deletion.

A native journal persists the exact native place and affected chat IDs. Local archive/delete and its positive disposition journal entry share a transaction. Backend finalization applies all backend dispositions atomically. A pending journal holds the affected native workspace across daemon restarts. A vanished directory without positive removal evidence remains a broken workspace; it never proves explicit removal.

## Verification

- `bun test ./test/backend-worktree-removal-foundation.test.ts --timeout 20000` from `apps/daemon`: exit 0, 4 tests, 57 assertions. Extended the existing fixture with real HTTP denial of client access, strict actor/set validation, revoked-grant admission denial, one-shot admission, and idempotent finalization after revocation. Existing exact-reservation, partial-outcome and private-backup migration checks remain passing.
- Scoped Biome check of backend service, HTTP schema, server and extended foundation fixture: exit 0 after formatting.

Native and integrated worker fixture results and remaining reconciliation limits will be recorded after integration. No live removals, Electron, full suite, restart, staging, commit or PR were performed.

## Remaining gates before a client removal capability

- A future client reservation/confirmation route must bind the initiating authorized workspace session and its credential lifetime. The current internal reservation pins a user and authority epochs; it does not pin a workspace session. No client can create a reservation through the HTTP contract in this slice.
- A lost admission response or interruption after admission can leave the backend `started` while no complete native outcome is available. Reservations remain held. There is no automatic destructive retry or claim that disappearance completed removal.
- Positive `tree-removed` evidence with an uncommitted local disposition remains held for explicit disposition reconciliation. Re-running archive/delete cascades can repeat attachment or workflow effects; this slice does not guess how much of that cascade ran.
- The execution policy currently requires a clean worktree and retains the branch. Native dirty-discard and optional branch-deletion confirmation remain outside this slice.

These are concrete reasons to keep removal unadvertised. Successful native completion and lost backend-finalization responses have an automatic, non-destructive reconciliation path.

## Changed owners

- `apps/daemon/src/backend/worktreeRemovals.ts`, `worktreeRemovalHttp.ts`, `server.ts`: worker-only durable admission and outcome HTTP boundary.
- `apps/daemon/src/backend/worker/worktreeRemovals.ts`, `worker.ts`, `apps/daemon/src/daemon.ts`: exact link attestation and existing worker rescan integration.
- `apps/daemon/src/domain/worktreeRemovalJournal.ts`, `workspaceRemoval.ts`, `workspaces.ts`, `apps/daemon/src/store.ts`: durable native execution, admission hooks and persistent holds. Holds also cover project structure changes after local chat deletion; internal bypass ends when the executor settles.
- `apps/daemon/src/db/migrations.ts`: native schema 62 journal.
- Fixtures: `apps/daemon/test/backend-worktree-removal-foundation.test.ts`, `backend-worker-worktree-removals.test.ts`, `worktree-removal-journal.test.ts`.

The integrated worker fixture uses a real disposable registered worktree and a second worktree. A failed first finalization leaves the native journal completed and backend started. Reconciliation finalizes without Git replay and preserves an unrelated directory recreated at the removed pathname. Other cases exercise a granted member, an unlinked descendant, and grant revocation while the native queue is held. Native fixtures additionally cover exact descendants, archive/delete, branch retention, dirty/idle guards, interrupted Git, external disappearance, synchronous final validation and atomic disposition journaling.

## Final integrated check and review

On base `43e246a25` with the changed owners above uncommitted, the independent reviewer ran:

```sh
# From apps/daemon
bun test ./test/backend-worktree-removal-foundation.test.ts ./test/worktree-removal-journal.test.ts ./test/backend-worker-worktree-removals.test.ts --timeout 20000
```

Result: exit 0, **19 tests, 143 assertions**. Scoped Biome passed all 14 changed source/test files, exit 0. `git diff --check` passed. The daemon typecheck had no changed-path errors but exited 1 on existing Electron browser tests and imported desktop renderer ambient-type errors. No broader typecheck pass is claimed.

Combined authorization/crash review found and fixed a durable project-structure guard gap: project deletion and folder/settings changes could previously skip durable holds when no in-memory reservation survived. The corrected fixture exercises the real `project.delete` command and its conflict code, including a journal whose local chats have already disappeared. Review found no remaining defect in the internal worker path. The client-capability gates above remain unresolved and are not advertised as complete.

## Session confirmation and recovery follow-up

The backend now previews the exact affected chats and binds confirmation to the initiating workspace session, chat and machine. Status stays available to the initiating user through an authorized machine session after chat disposition. Positive native journal evidence can resume metadata work under the original live session. Ambiguous Git outcomes hold reservations and report reconciliation required. Removal currently supports clean worktrees and retains their branches.

The combined daemon command above passed on the integrated patch with 34 tests and 252 assertions, including exact shared archive and delete, queued session closure, private participants, lost finalization and valid versus ambiguous recovery. Desktop integration and Electron verification remain separate.
