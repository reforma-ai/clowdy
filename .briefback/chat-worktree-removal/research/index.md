# Chat Worktree Removal — Research

## Question and scope

In a one-chat-per-worktree workflow where each chat creates a worktree and ships via PR into `main`, deleting (or archiving) the last active chat should make it effortless to remove the worktree and its branch (plus the `origin` branch when Source Control Sync is enabled), while safely handling uncommitted changes, unmerged commits, open PRs, archived sibling chats, standalone worktrees, and blocked states.

## Current behavior

- **Delete chat UI (`packages/app/src/features/chats/deleteChat.tsx`):**
  - Chats with `!hasRuns && threadCount === 0` skip the confirmation dialog and send `chat.delete` immediately without removing any worktree.
  - Otherwise opens `openConfirmModal` and queries `GET /v1/chats/:id/workspace` (`getChatWorkspaceRemoval`) only when `chat.workspace?.managed === true`.
  - Renders a single `Checkbox` ("Also remove the worktree and its branch"), unchecked by default, only when `answer.removable === true`. When `false`, the option disappears silently with no explanation.
- **Daemon inspection and removal (`apps/daemon/src/domain/workspaceRemoval.ts`):**
  - `checkRemoval` refuses (`removable: false`) whenever:
    - `isStandaloneWorktree(record)` is true (worktree created via `+ New worktree`).
    - Any other chat — including **archived** chats (`busyChat` checks `chat.archivedAt === undefined || target.allowed.size > 0`) — references the workspace.
    - Any uncommitted/untracked file or checked-out submodule exists (`unsaved`).
    - `HEAD` or `record.branch` is not a direct ancestor (`git merge-base --is-ancestor`) of `refs/heads/<base>` (checked before `refs/remotes/<base>`, so stale local `main` blocks even after `git fetch`). Squash-merged PRs, rebase-merged PRs, cherry-picked commits, and unfetched remote merges all read as unmerged.
  - `removeChatWorkspace` calls `removeWorktreeAndBranch` without `--force` and always deletes the local branch; it has no support for `discard`, keeping the branch while removing the worktree, or deleting `origin/<branch>`.
  - `deleteChat` (`apps/daemon/src/domain/chats.ts`) deletes the workspace row only when `!isStandaloneWorktree(workspace) && chatsOfWorkspace.length === 0`.
- **Archive chat (`packages/app/src/features/chats/archiveChat.ts`, `useChatActions.ts`):**
  - Always archives immediately with no dialog and shows an Undo toast. `chat.setArchived` is currently synchronous only (`chatHandlers['chat.setArchived']`) and has no worktree removal option.
- **Existing primitives to reuse:**
  - `apps/daemon/src/git/status.ts` — `resolveRef` resolves a base ref properly preferring `origin/<name>` when local `<name>` is equal or behind `origin/<name>`.
  - `apps/daemon/src/git/nativePullRequest.ts` — `services.pullRequests.read(place)` reads the branch's PR (`state: 'open' | 'draft' | 'merged' | 'closed'`, `number`, `title`, `url`, `head`, `headCommit`).
  - `apps/daemon/src/commands/workspace.ts` + `apps/daemon/src/git/switch.ts` — `services.deleteLinkedOrigin` (Team GitHub) and `services.gitSwitch.deleteConfirmedOriginBranch` (native owner) perform pinned remote `origin` branch deletion.
  - `apps/daemon/src/db/appSettings.ts` (`readGitAutoSync`) and `packages/app/src/features/changes/gitAutoSync.ts` (`gitAutoSyncOf(transport).enabled`) expose the Source Control Sync preference.
  - `packages/components/src/Switch/Switch.tsx` already supports `disabledReason` (hover/focus `Tooltip`) and renders `<Spinner>` inside `.handle` when `isPending`, while `@clowdy/icons/12` exports `Lock`.
  - `packages/protocol/src/backendWorkspace.ts` gates remote daemon command versions via `WORKSPACE_CONTRACT_REVISION` (currently `6`) and `workspaceCommandRevision`.

## Relevant files

- `packages/components/src/Switch/Switch.tsx`, `Switch.module.css`, `Switch.test.tsx` — Switch component and styles
- `packages/protocol/src/api.ts` — `ChatWorkspaceRemoval` response type
- `packages/protocol/src/commands.ts` — `chat.delete` and `chat.setArchived` schemas
- `packages/protocol/src/backendWorkspace.ts`, `workspaceCapabilities.ts` — cross-device contract revision and policy
- `apps/daemon/src/domain/workspaceRemoval.ts` — `workspaceRemoval`, `removeChatWorkspace`, `checkWorkspaceRemoval`, `removeWorktreeAndBranch`
- `apps/daemon/src/domain/chats.ts` — `deleteChat`, `setChatArchived`
- `apps/daemon/src/commands/chat.ts`, `apps/daemon/src/commands/index.ts`, `apps/daemon/src/http/routes.ts` — command execution and HTTP route
- `packages/app/src/daemon/fixtureTransport.ts` — fixture transport parity for `getChatWorkspaceRemoval`, `chat.delete`, `chat.setArchived`
- `packages/app/src/features/chats/deleteChat.tsx`, `archiveChat.ts`, `useChatActions.ts`, `packages/app/src/features/agents/ArchiveButton.tsx` — chat deletion and archival UI
- `packages/i18n/messages/desktop/{en,ru,es}.json` — UI copy

## Constraints

- A feature must work identically on local and remote devices (`transport.capabilities`, `BACKEND_WORKSPACE_COMMAND_POLICY`, `WORKSPACE_CONTRACT_REVISION`).
- Archived sibling chats must stay readable in Archive when their worktree is removed on disk (mark workspace `ready: false` and emit `chat.upserted` instead of deleting archived chats).
- Non-owner members on a shared machine may delete `origin` branches only via `services.deleteLinkedOrigin` (Team GitHub permission), never via owner-only local credentials.
- Remote `origin` branch may already have been deleted by GitHub's "Automatically delete head branches" on PR merge while local `refs/remotes/origin/<branch>` is still stale: handle already-deleted remote refs cleanly without failing or showing false warnings.
- UI single-sentence text ends without a period (`AGENTS.md`); no `tabular-nums`; no tooltip over already-visible text.

## Verification

- Component tests: `bun run test src/Switch/Switch.test.tsx` in `packages/components`
- Protocol tests: `bun run test src/backendWorkspace.test.ts` in `packages/protocol`
- Daemon tests: `bun test test/chat-workspace-removal.test.ts --timeout 20000` in `apps/daemon`
- App tests: `bun run test src/features/chats/deleteChat.test.ts src/features/chats/archiveChat.test.ts` in `packages/app`
- Typecheck & lint across touched packages
- Visual screenshot verification via fixture renderer on port 5300 + `apps/desktop/scripts/screenshot.ts` (light & dark themes, safe / obstacle / alert / locked states)
