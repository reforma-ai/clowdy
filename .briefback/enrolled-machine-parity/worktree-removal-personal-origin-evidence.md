# CLO-761: Personal enrolled origin removal

Explicitly Personal routed chats can now remove their confirmed origin branch through the enrolled machine's existing native Git credential route. This applies to an authorized owner on a private machine and a fully granted user on a shared machine. The Team path still requires the backend GitHub App issuer and never falls back to Personal.

Implementation and focused checks use `4d21679d2` plus the uncommitted daemon/backend/worker/native Git hook, protocol and fixture changes listed below. No desktop files were edited.

## Contract and compatibility

Negotiate `chat-worktree-removal-personal-origin-preview`, then POST `.../worktree/removal-personal-origin-preview` with `{ expectedPlace }`. The existing opaque preview token, operation ID, confirmation flags and status shape remain in use. An offered Personal origin choice adds `identity: 'personal'`; its `repository` label is provider-neutral `host/owner/repo`. The client still confirms only `previewId`, `disposition`, `deleteBranch: true` and `deleteOrigin: true`, plus `discard: true` when required. The client cannot select an execution identity, URL, ref or native target through the confirmation body.

The old origin-preview operation retains its Team-only contract. Personal-bearing operations require worker version 4 and stay hidden from version 3 pollers; their admission is also refused for older workers. Version 3 Team and version 2 local-only operations keep their existing behavior. A worker without a native Personal executor does not claim version 4 support.

The existing origin outcomes remain truthful. A known refusal before push finalizes the already completed local disposition with a warning. Once a push starts, an ambiguous result remains `reconciliation-required`; no push is replayed or inferred from remote-ref absence.

## Authority and effect boundary

`apps/daemon/src/backend/worktreeRemovals.ts` persists the Personal identity and backend folder-configuration pin alongside the existing full session/credential/peer/epoch, exact participant, native snapshot, URL and ref pins. Personal authority requires the existing full machine grant and readable affected chats. It does not require machine ownership or an App issuer.

The worker verifies the initiating link is still explicitly Personal before any local removal effect and again after local disposition through the durable journal. `backend/worker/removalOrigins.ts` resolves the journal-pinned repository folder rather than a deleted chat or a caller-supplied path. It invokes the existing `GitSwitch.deleteConfirmedOriginBranch` service, preserving native queues, picker safeguards, configured credential routing and conditional deletion.

The worker-only `personal-origin-admit` endpoint accepts only journal/fingerprint evidence and a finite `check` or `start` stage. `check` reauthorizes the original actor before native credential authorization begins. After native network/credential awaits, `start` reauthorizes every participant and the original live machine session and records the durable one-shot origin admission. Native URL/ref policy is validated again, then a synchronous membership/mapping/identity check and the journal's existing `beforeEffect` marker run immediately before the native push.

No native linked-project or machine refusal policy was loosened. The Team executor still requires the Team identity, existing push grant, App issuer and removal-bound ephemeral lease. A Team operation cannot enter the Personal admission path.

## Focused verification

The disposable fixtures use the real backend, session channel, worker mapping, native removal journal and `GitSwitch` service. GitHub/GitLab-looking configured origins are redirected only by the fixture's native `GitNetwork` adapter to temporary bare repositories. No live remote, stored credential, SSH agent or real account is used.

`bun test ./test/backend-worker-worktree-removals.test.ts -t 'Personal|Team origin on the Personal' --timeout 20000` covers:

- GitHub Personal success for a private-machine owner and GitLab Personal success for a shared-machine granted user
- Version 3 polling/admission refusal for a version 4 Personal operation
- Identity changes before removal, and during native credential authorization, with no identity fallback
- Full-grant revocation while native credential authorization awaits, preventing the origin push
- An advanced remote ref preserved by native `--force-with-lease`, with an uncertain rejected-push result never replayed
- Team without an App issuer remaining unavailable without touching the Personal credential route

The focused run passed seven tests with 68 assertions. The finite protocol preview/body/old-peer check passed. Scoped Biome passed across the eleven changed source/test files. Daemon typecheck reports no new changed-path errors; it still exits 1 on the existing Electron-test and desktop ambient `Window.desktop`/Bun `fetch.preconnect` errors.

The coordinator owns the final combined fixture run and review. No full suite, Electron/startup check, live host, restart, staging, commit or PR was performed.

## Combined gate and critical review

Reviewed `4d21679d2` plus the uncommitted eleven daemon/protocol source and test files above. No additional production defect or authority widening was found. The review traced Team versus Personal dispatch, session and participant reauthorization, identity changes across credential awaits, final native ref/URL checks, one-shot backend and native journal markers, and version 4 polling/admission refusal for older peers.

Final grouped checks:

- From `apps/daemon`: `bun test ./test/backend-worktree-removal-foundation.test.ts ./test/backend-worker-worktree-removals.test.ts ./test/worktree-removal-journal.test.ts --timeout 20000` — exit 0, **75 tests, 554 assertions**
- From `packages/protocol`: `bun run test -- src/backendWorkspace.test.ts` — exit 0, **226 tests**
- Scoped Biome over all eleven changed source/test files — exit 0, no fixes needed
- `git diff --check` — exit 0

Desktop integration still needs to negotiate and call `chat-worktree-removal-personal-origin-preview` / `removal-personal-origin-preview` when offering Personal support. Confirmation and status keep their existing shapes; the optional Personal identity and provider-neutral repository display metadata are documented above. Old workers continue to refuse rather than drop the choice.

No full suite, Electron, startup, live remote, restart, staging, commit or PR was performed. The existing ambient typecheck failures remain as recorded above; the review did not repeat that broad check.
