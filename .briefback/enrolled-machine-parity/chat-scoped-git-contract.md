# Git actions for a routed chat's worktree

Research for `CLO-760`, 2026-12-11. Source baseline: `3ca42f77e7fe2025ffe9bd5eb30a38081e88919e`. This proposes an implementation contract; it does not authorize or implement the policy change. Scoped-member workspace policy remains pending.

## Recommendation

Use the existing full-machine session, with a separate finite chat Git namespace that re-resolves the canonical place for every request. Start with Changes reads, viewed marks, path-selected commit and discard. Keep the existing native linked-project refusal intact. Do not enable all typed native Git operations merely because a chat binding returned local IDs.

Local commits and discards can run for an owner or explicitly granted full-workspace member who can read the chat, provided they target that chat's exact current place. They run with the machine's repository configuration, signing setup and hooks. A backend actor authorizes the action; that does not make the actor the Git author or supply the actor's personal credentials. The UI must distinguish this from the backend GitHub identity.

Fetch, push and PR creation keep the actor-aware backend GitHub path. Full machine trust alone must not select the machine's personal credentials for a routed team chat. Pull, sync, publish, remote deletion, PR lookup and GitLab operations are not supplied by the current team execute API; keep them unavailable on this new path until an explicit actor-aware contract exists.

## What the code currently enforces

| Source | Relevant behavior |
| --- | --- |
| `packages/protocol/src/backendWorkspace.ts` | Explicit negotiated operations and strict method/path/query/body policy. Local Git writes include viewed marks, commit/discard/init/switch/branch-create/branch-delete/stash; no generic Git executable or arbitrary proxy. Branch deletion schema excludes origin deletion. Writes have a 130-second transport deadline, reflecting native signing/hooks that may take 120 seconds |
| `apps/daemon/src/backend/workspace/commands.ts`, `localWorkspaceProject` | Every native repository write through a machine session is refused for a backend-linked project. `localWorkspaceCommand` independently excludes linked projects and routed chats/related threads from ordinary machine commands |
| `apps/daemon/src/http/routes.ts`, `machineRefusal` | Applied before native viewed mark mutations, commit/discard/init, switch, branch create/delete and stash. Native routes then resolve project/folder/workspace with `resolvePlace` and call the existing services |
| `apps/daemon/src/domain/places.ts`, `resolvePlace` | Worktree must be the specified project's specified folder, ready, and present on disk. Never converts a missing worktree to the root checkout |
| `apps/daemon/src/backend/workspace/sessions.ts` | Full-trust session ownership, machine access, credential/epoch/revocation, finite negotiated capability checks. Binding additionally checks backend chat read and canonical machine/folder/mode |
| `apps/daemon/src/backend/worker/binding.ts`, `resolveChatBinding` | Resolves receiving membership backend + exact chat link, project Space link, portable folder, local native chat/folder and worktree; supports explicit root mapping or deterministic provisioned managed root. Pending/not-ready/missing are distinct from a usable descriptor |
| `apps/daemon/src/git/commit.ts`, `GitWrites.commit` | Path-selected commit uses `selectChanged`, rejects unsettled/conflicted operations, serializes writes, preserves unrelated staging and attempts rollback of newly staged files on failure. Uses machine Git configuration/signing/hooks/identity. `conclude` follows a distinct whole-operation path |
| `apps/daemon/src/git/discard.ts`, `GitDiscard` | Validates actual selected changes, then restores/removes them. Native route explicitly notes filters such as Git LFS may fetch; “local” describes the requested operation, not a guarantee that repository hooks/filters cannot access the network |
| `apps/daemon/src/git/switch.ts`, `GitSwitch` | Serializes place and shared-repository mutation, handles dirty carry/leave and managed stashes, checks unsettled runs/operations and branch holders. Worktree switching has a merge/base safety check. Local branch and stash state is shared across the repository, not confined to one worktree |
| `apps/daemon/src/git/stash.ts`, `ManagedStashes` | Repository-common storage with one managed snapshot per branch; restore can mutate the selected place, delete changes shared saved state |

The typed machine Git slice is therefore useful validation and transport infrastructure, but its existence does not grant writes on linked projects. Replaying `/projects/:localId/git/commit` after binding currently remains forbidden, correctly.

## Credential boundary

`apps/desktop/src/renderer/features/changes/gitHubPolicy.ts` (`WindowGitHubPolicy`) derives gates from the window's worker/project/chat inventory. Unknown routing blocks credentialed work. `gitHubIdentityGate.ts` wraps transport actions, retains an issuing chat through `withIssuingChat`, and checks that it uses the requested place. Without an issuing chat it judges every chat at that place. Personal actions require `verifyOwner`; team actions use backend execute and never retry natively.

`gitHubIdentity.ts` resolves the backend connection, Space, machine, portable folder, repository and selected identity. Its personal gate verifies that the signed-in backend user owns the machine; an explicit workspace grant is insufficient. Its team executor calls `POST /v1/spaces/:space/github/execute` with identity, machine, repository, operation, backend chat and portable folder. These checks currently describe this computer's worker inventory; passing a remote local chat ID to the window policy cannot establish remote identity.

`apps/daemon/src/backend/server.ts`'s GitHub execute route requires a client principal and issuer, reads the chat under that principal, verifies machine/folder/ready state and canonical Space repository, and obtains a lease through `BackendGitHub.authorize`. PR creation accepts only the bounded title/body/head/base shape. Clone/fetch/push use the machine's ephemeral Git channel.

`apps/daemon/src/backend/github.ts` (`authorize`, `execute`) validates the team repository grant and its allowed operations and revisions, machine use, actor and lease. It issues scoped installation tokens through a trusted executor, not a token-returning API. `githubOperations.ts` fixes the Git commands, validates repository identity, hardens credential transport and refuses native credential fallback. `checkTeamPush` checks the current branch against the pinned expected branch.

`apps/daemon/src/backend/worker/github.ts` (`workerGitResolver`) checks receiving membership/machine, backend chat link/project and native place, and rechecks mapping around credential use. Its normal fetch/push mapper currently requires a `folder_links` entry and uses the chat workspace's recorded branch for push. A ready binding can instead use a deterministic managed root, so binding readiness alone does not prove this network path supports that chat. Branch switching can also leave the recorded workspace branch different from actual HEAD; keep push fail closed, rather than rewriting expected branch from a UI claim.

Do not expose personal account/host selectors, native `gh`, GitLab sign-in, arbitrary remotes, or provider account introspection through the chat Git session. Show team repository/grant status from the backend identity source. When that source is unavailable, disable network/PR actions with retry; do not show the orchestrator computer's logged-in account as the remote account.

## Proposed finite contract

Use `S = /v1/workspace-sessions/:sessionId/spaces/:spaceId/chats/:backendChatId/git`. These are new explicit shapes, negotiated under distinct operation names (`chat-git-*`), not an optional switch on existing native project routes.

| Method and suffix | Request beyond canonical context | Native result/service to reuse |
| --- | --- | --- |
| `GET S/head`, `/status`, `/changes`, `/branches`, `/file`, `/viewed` | Existing bounded scope/path/from/oldPath queries applicable to that operation only | Existing Git reads and typed results |
| `POST S/viewed` | `{scope,path,revision,expectedPlace}` | Native viewed revision/path validation and mark storage |
| `DELETE S/viewed` | Strict JSON `{scope,path,expectedPlace}`; this new operation explicitly declares a JSON body | Native viewed clear |
| `POST S/commit` | `{paths,message,expectedPlace}`; exclude `conclude` initially | `GitWrites.commit` with canonical `Place`, native result/errors |
| `POST S/discard` | `{paths,expectedPlace}` | `GitDiscard.discard` with canonical `Place`, native result/errors |

`expectedPlace` is a stale-selection precondition containing the local project/chat/folder/workspace IDs from the last successful binding, including an explicit null workspace for root mode. It conveys no authority. The worker must derive every ID and path from membership and existing records first, then compare exact equality. No request-supplied path, project, folder or workspace may become the target. A mismatch returns conflict/rebind-required before a mutation. A backend chat identifier and Space alone are the authority address; local IDs only prevent an old UI confirmation from applying after mapping changed.

Reuse native path, scope, batch and message bounds from `backendWorkspace.ts`; strict schemas reject extra keys, remote refs, credential fields, arbitrary command text and destinations. Reads should also pin their place or be generation-tagged so responses after a chat switch are dropped. No new generic native project route or unsigned loopback header grants linked writes.

Implementation should resolve to a validated internal chat context and invoke the existing service entry points with that context. Factor the existing native route's body validation and viewed-mark handling where needed. Keep `machineRefusal` and the native machine-command guards unchanged. Do not strip `x-clowdy-machine-workspace`, add a client-controlled “trusted” header, or call the unguarded native route without it. The new boundary is the audited, chat-addressed worker dispatcher, not a hole in the old guard.

## Authorization and mutation timing

1. Backend validates the owned, live full-machine session and advertised operation, authenticates the actor, applies existing chat visibility/access, and matches canonical `chat.machineId` to the session. Pending/not-ready chat never dispatches a mutation. Backend supplies canonical portable folder/mode, not client claims.
2. Worker validates membership/backend/machine and exact mapping using the binding resolver. A missing/old nullable folder link, wrong Space/backend, absent worktree or non-ready descriptor fails closed without root/local fallback.
3. Re-resolve and compare the full canonical context immediately before the service mutates, after waiting for native place/repository serialization. A check only before entering a queue leaves a revoke/remap race. Existing services currently own these locks, so add a narrow validated-context/admission callback at their mutation boundary rather than layering a second lock around a service that reacquires the same lock.
4. Backend repeats authority checks on dispatch/response and cancels queued requests on revoke. A worker dispatch must distinguish waiting from mutation started. Check live session authorization immediately before granting start; if the channel/session is lost before that, refuse. This is an implementation requirement, not a property supplied by the binding read today.
5. Once native Git mutation starts, preserve the current non-cancellable-write behavior: do not kill a commit in the middle or replay it. Revocation stops new actions and the UI's access to results; it cannot roll back an already admitted mutation. If response is lost, show an uncertain outcome, refresh on reauthorization and require an explicit next action. Never automatically retry commit/discard.

A full trust grant is OS-level trust here: hooks, signing programs and filters may execute as the machine user. If the intended product requires per-actor commit authorship or prohibits machine credential use even inside hooks/filters, that requires a separate hardened execution policy; it cannot be inferred from chat readability.

## Operations to defer

| Operation | Disposition |
| --- | --- |
| Viewed marks | Smallest initial write, scoped to exact place/scope/revision; storage is shared native state, not a personal per-backend-user mark |
| Commit selected files, discard selected changes | Initial slice after the mutation admission boundary above; keep native refusal/confirmation behavior |
| Commit with `conclude` | Separate capability: settles a merge/rebase-style operation rather than only the selected file set. Do not silently pass it through the first commit schema |
| Switch branch | Can be full-trust-authorized later, but changes the checkout's branch and may run hooks/save or restore stashes. Preserve native worktree merge/base guards, active run checks, dirty-policy choice and refresh binding/HEAD afterward. Decide how recorded branch and team push identity remain consistent first |
| Create/delete local branch | Full trust can authorize repository-wide ref mutation, but this is broader than “this chat's worktree”. Keep outside first exact-place slice. A later finite contract must preserve deletion preview's expected commit, unmerged confirmation and branch/worktree-holder checks. Never allow remote deletion fields |
| Managed stash list/file/diff/files/restore/delete | Repository-wide branch snapshots. Defer to a separately named repository capability; a worktree-only UI must not suggest isolation it lacks. Preserve exact branch/OID and clean/current-branch checks |
| Git init | Not needed for an existing routed Git worktree; keep excluded |
| Worktree list | Existing full-machine read exists. For a chat panel, prefer the bound workspace descriptor and a targeted fresh read of that worktree, rather than accidentally displaying the orchestrator computer's list |
| Worktree create/open/remove, comparison-base mutation | Native commands remain blocked on linked projects. Removal can affect shared chats and requires exact expected chat IDs, archive/delete decisions and current run checks. Needs a dedicated actor-aware lifecycle contract; do not enable generic `workspace-command` |
| Fetch/push/PR creation | Existing actor-aware team GitHub execute path; no native fallback. Personal path remains owner-only with fresh backend identity verification and explicit remote transport support |
| Pull/sync/update/publish/remote branch deletion/PR queries/GitLab | Not supported by the current team action contract. Keep disabled pending finite actor-aware implementation; do not turn them into native machine operations |

## Renderer and confirmations

Reuse the existing `Transport` Git methods and native result/error models through an adapter bound to the selected chat. The adapter translates a fixed method to `S`, supplies exact-place preconditions, and refuses any method outside negotiated capabilities. Ordinary local chats keep their native transport. Network methods delegate to the backend connection's actor-aware identity executor, not that adapter's native HTTP client.

Concurrent, uncommitted `apps/desktop/src/renderer/features/sidePanel/workspaceTarget.tsx` already models `ChatWorkspaceTarget` with connection/backend/account/machine/Space/backend chat, full-workspace authorization, actual project/place and transport, plus disposal guards. Extend that seam with per-target Changes/Git state; do not wire the remote panel to window singleton stores or resolve identity with the local window inventory. Preserve issuing-chat attribution across asynchronous confirmation callbacks. A null/unavailable target must disable actions, never resolve to the local default transport.

Cache keys and stale-response checks must include account, connection/backend, machine, backend chat, canonical place and target generation. Dispose subscriptions and ignore old requests on chat/account/session changes. Display the actual machine and worktree in destructive confirmations. Commit retains the selected files/message and machine-configured author/signing explanation; discard retains selected paths and destructive confirmation. Revalidate after confirmation and refuse changed place/selection rather than applying it somewhere else. Preserve native stale branch/OID/ref checks for later capabilities. Refresh status/changes/viewed/HEAD after success; do not assume backend transcript events carry Git invalidations.

## Recommended implementation order and decisions

1. Add negotiated chat-addressed Changes reads and viewed marks, exact binding reuse and stale-response isolation. Keep legacy/native linked write guards intact.
2. Add the queue-to-mutation admission boundary, then selected commit/discard with existing native checks and confirmations. Verify owner/granted, scoped denial, private other chat, cross-backend/Space/machine, missing/stale/remapped worktree, revoke while queued, lost response/no replay, and unchanged linked native denial on disposable fixtures.
3. Wire per-target Changes state and identity display through the current chat workspace scope. Verify remote A → remote B → local selection without cached credentials/place leakage.
4. Separately reconcile team push mapping for managed roots and branch identity. Reuse backend GitHub execute; verify denial never invokes native `gh`/Git credentials.
5. Decide whether to expose repository-wide branches/stashes, whole-operation conclude and worktree lifecycle; implement each as an explicit later capability rather than widening the initial namespace.

Remaining product decisions: machine-configured commit authorship/signing for granted members versus actor authorship; exposing repository-wide ref/stash state under a worktree panel; branch-switch behavior versus pinned team push branch; actor-aware PR reads and non-GitHub/personal remote actions; lifecycle policy for shared worktree removal. None requires inventing scoped-member filesystem access.

## Coverage limits

This was read-only source research. No tests, live host, app restart, commit or PR was run. The route and service behavior above was traced in source, not exercised. Desktop scope files are concurrent work, not an established committed API. The binding prerequisite is implemented at the recorded baseline; the proposed chat Git namespace, mutation admission handshake and per-target identity integration are not implemented.
