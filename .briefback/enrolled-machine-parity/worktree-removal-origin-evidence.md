# Worktree removal origin opt-in

Focused checks ran at `84cdf01f9` with the uncommitted origin changes in daemon/backend/worker/native services, protocol schemas and the disposable fixture. Desktop changes from another agent were not edited or tested here.

Origin deletion is an explicit choice alongside local branch deletion. AutoSync does not control it. Enrolled origin deletion supports a GitHub team identity with the initiating actor's existing push grant and a configured backend issuer. Personal credentials and GitLab on enrolled machines remain unsupported; neither falls back to the machine's credentials.

## Public contract

Negotiate `chat-worktree-removal-origin-preview`, then POST `.../worktree/removal-origin-preview` with the existing `expectedPlace`. A ready preview can add `choices.deleteOrigin: { branch, commit, repository }`. Its content, URL and ref pins remain server-held behind the opaque preview token. `choices.originUnavailable` distinguishes `not-present`, `personal-identity`, `unsupported-provider`, `not-authorized` and `issuer-unavailable`; clients hide the origin choice in these cases.

The existing confirmation accepts `deleteBranch: true` together with optional `deleteOrigin: true`, plus `discard: true` when required. Local-only preview tokens cannot authorize origin deletion. The operation ID supplied before confirmation remains the way to recover a lost confirmation response through a status read.

Status adds `deleteOrigin` and `originOutcome`. Local completion with `failed` or `not-attempted` origin deletion finalizes with a warning. A started origin push with an uncertain result keeps `reconciliation-required`; no push is replayed. Older worker pollers cannot see origin-bearing operations and cannot admit their network action. Version 2 local-only options and earlier clean operations retain their contracts.

## Authorization and execution

Source paths below are relative to `apps/daemon/src`.

`backend/worktreeRemovals.ts` pins the original live workspace session, credential/peer/epoch proof, exact participants, native content pin and origin grant revision. Preview, confirmation and network admission independently check the initiating actor's current access. The origin request contains only operation and native journal evidence. Backend admission records the one-shot network attempt durably before asynchronous token issuance.

`backend/github.ts` provides an internal removal-only `delete_branch` lease backed by the existing `push` grant. The public generic Git authorizer and executor cannot request it. A repository-scoped App credential travels over the existing ephemeral worker channel and is never returned over HTTP or written into a durable envelope.

`backend/worker/removalOrigins.ts` rendezvous only with an already-running native journal. It resolves the pinned repository folder after the local chat/worktree is removed, checks every persisted worker link, and requires the registered one-shot callback. `backend/githubOperations.ts` authenticates the remote HEAD and exact expected ref, verifies the configured push URL, and performs a fixed `--force-with-lease` deletion. The hardened executor also holds `GitSwitch.withConfirmedOriginBranch`'s existing native write/repository queues. It reruns the shared picker base/default/used-as-base/holder and exact ref/URL checks after authenticated remote preflight. The native journal's marker runs immediately before the Git process starts. No branch/ref/path/destination supplied by the confirmation caller selects the operation.

## Observed focused checks

- Disposable backend + worker + native journal fixtures used a real bare Git origin. Only the process runner's GitHub stand-in address was redirected to that disposable origin; no live origin or credential was used.
- Four initial origin cases passed with 44 assertions: granted actor App-token CAS success, advanced origin ref preserved, successful push followed by lost result held uncertain without replay, and personal identity hidden without fallback.
- Two further cases passed with 14 assertions: workspace grant revoked while token issuance awaited prevented the push, and unsupported provider/missing push grant hid the choice without token issuance.
- Two focused protocol tests passed: finite strict origin preview negotiation and refusal of native-credential origin fields through the generic machine workspace command.
- Daemon typecheck reported no new backend/protocol/native errors; it still exits 1 on the existing Electron-test and desktop ambient `Window.desktop`/Bun `fetch.preconnect` errors.

- After the shared native queue/validation wrapper was wired, `bun test ./test/backend-worker-worktree-removals.test.ts -t 'origin ' --timeout 20000` in `apps/daemon` passed all six origin cases with 59 assertions (exit 0).
- `bunx biome check` over the 16 changed backend, worker, daemon, protocol and fixture files passed without fixes (exit 0).

The parent owns the final combined fixture run and critical review. No Electron, full suite, live host, restart, staging, commit or PR was performed for these checks.

## Final combined review and verification

Independent review ran at `84cdf01f9` with the uncommitted daemon/protocol origin changes above. Desktop edits were excluded. Critical review traced explicit confirmation through session/participant/grant checks, removal-bound issuer admission, native repository queues, exact origin URL/ref checks, journal effect markers and partial reconciliation. No additional defect was found in the supported origin path.

Commands and results:

- From `apps/daemon`: `bun test ./test/backend-worktree-removal-foundation.test.ts ./test/worktree-removal-journal.test.ts ./test/backend-worker-worktree-removals.test.ts ./test/backend-github-operations.test.ts ./test/backend-github-channel.test.ts ./test/backend-worker-github.test.ts ./test/backend-github-issuer.test.ts --timeout 20000` — exit 0, **107 tests, 755 assertions**, seven disposable fixture files.
- From `packages/protocol`: `bun run test src/backendWorkspace.test.ts` — exit 0, **226 tests**.
- Root scoped `bunx biome check` over 24 changed daemon/protocol source and fixture files, including the new native HTTP and worker rendezvous modules — exit 0, no fixes.
- `git diff --check` — exit 0.

Native fixtures cover explicit local origin deletion, remote-tip advancement, absent executor, policy changes during preflight, durable ambiguous push, lost command receipts with replacement worktrees, finite native HTTP scope, merged tidy with archived chats and zero-chat recorded rows, and unmerged tidy refusal. Enrolled fixtures cover actor-issued repository credentials, stale remote refs, uncertain push without replay, unsupported identities/providers, and revocation during token issuance. Existing issuer/channel/resolver cases also passed in the combined run.

## Native desktop contract and remaining limits

For each recorded local row, read `GET /v1/projects/:id/worktree-removal-options?folderId=...&workspaceId=...[&tidy=true]`. The finite result contains `removable`, optional `reason`, `workspaceId`, `folderId`, `path`, `chatIds` and optional `confirmation:{dirty,contentPin,branch?,origin?}`. A native origin request uses `workspace.remove` with explicit `deleteBranch:true`, `expectedContentPin`, exact `expectedBranch`, and `expectedOrigin`; include `tidy:true` for a merged tidy row and preserve the row's existing chat disposition/expected-chat-set semantics. Origin is an independent explicit choice; Auto Sync does not enable it.

Keep the command request ID. The native journal operation ID is `native-worktree:<requestId>`; a lost response is read through `GET /v1/projects/:id/worktree-removal-operations/:operationId`, not a fresh mutation. The result contains phase, separate branch/origin outcomes, running state and reconciliation requirement. Unrecorded rows require native `workspace.open` before this preview. Tidy retains its merged/base and active-run safeguards.

Enrolled support remains GitHub team identity with a configured issuer and actor push authority. Unsupported identity/provider/authority hides the choice with finite reason metadata. Ambiguous network effects remain reserved and are never replayed. No Electron UI, live origin, full suite, app restart, staging, commit or PR was used or performed. Desktop integration is outside this check.
