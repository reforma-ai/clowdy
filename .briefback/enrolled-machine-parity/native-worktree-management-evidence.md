# Bound worktree comparison management

Smallest management slice after lifecycle source tracing, uncommitted. No deletion/open/create path is exposed.

## Implemented

Negotiated `chat-worktree-comparison-base`: POST `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/worktree/comparison-base`, strict `{expectedPlace,expectedBase:string|null,baseBranch}`. The client cannot choose a project/workspace command or destination. Root-checkout chats without a worktree refuse this action. expectedBase is compared with the independently resolved current comparison base; the canonical descriptor remains pinned across queue/admission.

The central native dispatcher maps this one operation to the existing native `workspace.setComparisonBase` command, generating request ID and canonical project/workspace IDs. The native command handler's explicit internal context path rejects every other command type and every mismatched project/workspace. It obtains the same path lock used by native worktree preparation/removal, requests one-shot backend admission, checks the context synchronously, then executes the existing synchronous command handler/transaction/result. Ordinary native linked-project command guards remain unchanged. The new operation uses full machine grant/ownership plus readable backend chat and canonical machine/Space mapping, like existing canonical operations.

`commands/workspace.ts` supplies branch validation, workspace availability refusal, comparison metadata update and events for native chats sharing this worktree. That native shared-worktree metadata behavior is preserved; no files, refs, process state or other worktree are changed. This command is metadata management: native behavior permits it during active runs, unlike removal/switch. No active-run deletion/switch safeguard is disabled or reused for a weaker purpose.

## Lifecycle trace and concrete removal fork

- `commands/workspace.ts` calls native `createStandaloneWorktree`, `openWorkspace` and `removeWorktree`; these are not generic routed commands here
- `domain/workspaces.ts` allocates/registers/sets up new worktrees and maintains preparation locks/availability guards; opening accepts a native path and can share a workspace. A routed candidate-selection contract must independently resolve the repository/path and define chat association
- `domain/workspaceRemoval.ts:removeWorktree` validates exact Git worktree membership, changed/locked/primary trees, active runs, affected chat IDs and confirmed archive/delete dispositions, reserves the path/chats and coordinates attachments/workflows and optional branch deletion
- Native local chat archive/delete is not itself authorization to archive/delete corresponding backend chats or rewrite worker chat links

The concrete fork is whether removing the selected routed worktree archives its backend chat while retaining transcript, deletes that chat, or only refuses removal. When any other chat shares the worktree, this slice's scope requires refusal rather than silently archiving/deleting it. Supporting removal of a shared tree would require separate per-chat backend authorization and exact confirmation for every affected chat, which is explicitly not introduced. Until that lifecycle decision and mapping protocol exist, removal remains unavailable. No native lifecycle confirmation or active-run guard is bypassed.

## Evidence

One focused command from apps/daemon: `bun test ./test/backend-chats.test.ts --timeout 20000 -t 'routed worktree comparison management'`: 1 passed, 12 assertions, exit 0.

Real disposable backend/enrolled worker, two routed worktrees in one project: bound base updates via native CommandResult, sibling metadata unchanged, stale expectedPlace/expectedBase denied, extra removal field denied, stale repeated update denied, and granted-member mutation queued on native lifecycle lock refused after grant revocation with original metadata intact. This scenario does not delete any worktree.

Protocol typecheck, seven-file scoped Biome and diff whitespace checks passed. Known daemon-wide outside-path type errors were not rerun. Critical source review passed: no generic command exposure, authority widening or nested-lock deadlock found. No broad tests, Electron, live host, restart, staging, commit or PR; renderer integration is separate.

Tested base `10d804ba28dc27c517cfa14d7940936658b9df18` plus uncommitted SHA-256:

```text
5d1129778700aa9c76afdfd3e11567f1e6786e2616e05f1acf29e855a368adfe  packages/protocol/src/backendWorkspace.ts
1ab1237eb5f6aec3335f9fff363e9cb41358f0f4b24d3209d2431de61a61e172  apps/daemon/src/backend/worker/workspace.ts
13bc3c7c72dd9ae0dbcd97ffbea7c21a0afba388cfe84278d97c9d4a5c4b0d25  apps/daemon/src/backend/workspace/sessions.ts
b9e17417dc2f08fba605d27a8d76168971d99adac0f219070e57492be3af168b  apps/daemon/src/http/workspaceDispatch.ts
8b6e32a4ddda074f05add296f5fcd578fadd18cd5081bf16e2eac84709d5f7c6  apps/daemon/src/http/routes.ts
a27b0c2d75a2c82c8372dfb52ab2e923b11f165bd39f3ba7714110a940ee43a7  apps/daemon/src/daemon.ts
c54aa2191fcfbacae0031debeaec959f9e8d8744337362070ad2a6999bbb5a0a  apps/daemon/test/backend-chats.test.ts
```
