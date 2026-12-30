# Chat Worktree Removal on Delete and Archive

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Let users cleanly remove the worktree and branch (plus `origin` branch when Source Control Sync is on) whenever deleting or archiving the last active chat in any Clowdy-managed worktree.
**Approach:** Add a locked handle-icon state to `@clowdy/components/Switch`, extend `@clowdy/protocol` and `apps/daemon` to inspect worktree safety (including standalone worktrees, archived siblings, cherry-pick/squash/PR integration, open PRs, and `origin` state) and execute flexible removal on both `chat.delete` and `chat.setArchived`, then wire an adaptive 1-vs-2 switch modal UI into Delete chat and Archive chat.
**Feature task:** `CLO-1181`
**Research and specs:** `.briefback/chat-worktree-removal/research/index.md`

**Decisions**

- **Eligibility:** Applies to all Clowdy-managed worktrees (`managed === true`), including both chat-created and standalone (`+ New worktree`) worktrees, whenever no other active (unarchived) chat outside the chat's subtree uses it. Unused chats (0 runs, 0 threads) also prompt if they are the last active chat in a ready Clowdy worktree on disk.
- **Archived sibling chats:** Archived chats never block worktree removal and are never deleted by it. When a worktree is removed while archived chats remain linked to it, mark the workspace `ready: false` and emit `chat.upserted` so archived chats stay readable in Archive.
- **Integration / merged detection:** A branch is considered integrated into its base or default branch whenever ANY of the following holds: ancestor (`git merge-base --is-ancestor`), identical tree (`git diff --quiet base commit`), cherry-pick/rebase equivalent (`git cherry base commit` has no `+ ` lines), or a merged PR matching the branch head (`pullRequests.read`). Base resolution uses `resolveRef` (preferring `origin/<base>` when local is behind/equal) with fallback to the folder's default/base branch.
- **Adaptive modal toggles:**
  - When **safe** (clean, no submodules, no open/draft PR, branch work integrated into base, not the base branch itself, not stranded detached HEAD): show **one combined switch** (`Remove worktree and branch`, or `Remove worktree` if detached HEAD), **ON by default**.
  - When **obstacles exist** (dirty files, submodules, unmerged/unpushed commits, open/draft PR, base branch, stranded detached HEAD): show **two switches** (`Remove worktree` and `Delete branch`), **both OFF by default** so the user can remove the local worktree folder while keeping the branch on git/origin, or opt into both. Turning `Delete branch` ON enables `Remove worktree`; turning `Remove worktree` OFF clears `Delete branch`. Whenever an enabled toggle hits an obstacle, render a warning `Alert` explaining the exact risk (including open PR closure when Sync will delete `origin`).
  - When **hard-blocked** (git lock, another space/folder, active run or running terminal, nested worktree, missing folder, read failure): show the switch in its **locked** state (full opacity, small lock icon inside the handle) with a hover/focus tooltip (`disabledReason`) explaining why.
- **Silent origin branch deletion with Sync:** When Source Control Sync (`autoSync`) is enabled and the branch is deleted, automatically delete `origin/<branch>` too (no extra remote-branch switch in the modal). Reuse Team GitHub (`deleteLinkedOrigin`) / owner native (`deleteConfirmedOriginBranch`) authorization, silently prune stale `refs/remotes/origin/<branch>` if the remote branch was already deleted (e.g. by GitHub auto-delete on PR merge), and surface any non-fatal origin deletion failure as a warning toast rather than failing the chat delete/archive.
- **Archive flow:** Archiving a chat stays instant 1-click with Undo for all chats EXCEPT the last active chat in a ready Clowdy-managed worktree, which opens an Archive confirmation modal with the same adaptive worktree/branch controls. Turning worktree removal OFF in that modal archives normally (with Undo toast).

**Assumptions**

- PR lookup during `GET /v1/chats/:id/workspace` must stay bounded (short timeout, never throwing if `gh`/`glab` is unavailable or offline) so the Delete/Archive dialog always settles quickly.
- Existing legacy `chat.delete` calls with `removeWorkspace: true` and no `workspaceRemoval` options continue working for older clients and tests.

**Reuse:** `resolveRef` (`apps/daemon/src/git/status.ts`), `resolveWorktreeBase` (`apps/daemon/src/git/worktreeBase.ts`), `services.pullRequests.read` (`apps/daemon/src/git/nativePullRequest.ts`), `services.deleteLinkedOrigin` / `services.gitSwitch.deleteConfirmedOriginBranch` (`apps/daemon/src/commands/workspace.ts`, `apps/daemon/src/git/switch.ts`), `gitAutoSyncOf` (`packages/app/src/features/changes/gitAutoSync.ts`), `Switch` `disabledReason` tooltip (`packages/components/src/Switch/Switch.tsx`), `@clowdy/icons/12` `Lock`.

## Out of scope

- Removing external (non-Clowdy) worktrees from Delete/Archive chat dialogs (remains in the Worktrees manager).
- Changing the existing 12-hour idle archived worktree background cleanup (`WorktreeCleanup`).

## Stage 1 — Add locked state with handle lock icon to Switch component

**Depends on:** None.
**Stage task:** `CLO-1183`
**Assignment:** Main orchestrator (direct).

**This stage:** Adds a `locked?: boolean` prop to `Switch` (and `SwitchIndicator`) in `@clowdy/components`. When `locked` is true, the switch is non-interactive like `isDisabled`, keeps full opacity instead of fading via `--opacity-disabled`, renders a small `Lock` icon centered inside `.handle`, and shows `disabledReason` on hover/focus through the existing tooltip wrapper.

- [x] Complete
  - [x] Add `locked?: boolean` prop to `Switch` and `SwitchIndicator` with `@clowdy/icons/12` `Lock` inside `.handle`
  - [x] Style `[data-locked='true']` in `Switch.module.css` without opacity fade, matching `DESIGN.md` tokens across `sm`, `md`, `lg` sizes
  - [x] Add unit tests in `Switch.test.tsx` covering locked rendering, non-interactivity, lock icon, and `disabledReason` tooltip

**Read**

- `packages/components/AGENTS.md` — component rules and token constraints
- `packages/components/src/Switch/Switch.test.tsx` — existing switch test patterns

**Files**

- `packages/components/src/Switch/Switch.tsx` — `SwitchProps`, `SwitchIndicatorProps`, `Switch`, `SwitchIndicator`
- `packages/components/src/Switch/Switch.module.css` — `.lock`, `[data-locked='true']` rules
- `packages/components/src/Switch/Switch.test.tsx` — locked state tests

**Done when:** `<Switch locked disabledReason="...">` renders a non-interactive full-opacity switch with a centered lock icon in its handle and shows its tooltip on hover/focus, passing `Switch.test.tsx`.
**Verify:** `bun run test src/Switch/Switch.test.tsx` in `packages/components`
**Evidence:** `bun run test src/Switch/Switch.test.tsx` (7/7 passed) and `bun run typecheck` in `packages/components`; visual check in `delete-locked-crop.png` (dark theme handle lock icon contrast and full opacity verified).

## Stage 2 — Protocol and daemon support for smart chat worktree removal on delete and archive

**Depends on:** None.
**Stage task:** `CLO-1182`
**Assignment:** Delegated `code` thread (owns `packages/protocol/`, `apps/daemon/`, `packages/app/src/daemon/fixtureTransport.ts`).

**This stage:** Extends `ChatWorkspaceRemoval`, `chat.delete`, and `chat.setArchived` so the daemon inspects any Clowdy-managed worktree (including standalone) when no other active chat uses it, ignores archived sibling chats as blockers, checks branch integration across ancestry/tree-diff/cherry-pick/merged PR, reports open/draft PRs, dirty/submodules/unpushed/origin state and hard blocks, and executes removal with `discard`, `deleteBranch`, and silent `deleteOrigin` on both Delete and Archive while keeping remaining archived chats intact (`ready: false`).

- [x] Complete
  - [x] Extend `ChatWorkspaceRemoval` in `packages/protocol/src/api.ts` and `chat.delete` / `chat.setArchived` schemas + `WORKSPACE_CONTRACT_REVISION` (`7`) in `packages/protocol/src/commands.ts`, `backendWorkspace.ts`, `workspaceCapabilities.ts`
  - [x] Update `workspaceRemoval` and `removeChatWorkspace` in `apps/daemon/src/domain/workspaceRemoval.ts` (standalone included, archived siblings ignored, `resolveRef` base resolution, ancestry + tree-diff + `git cherry` + bounded PR check, open PR + unpushed + `hasOriginBranch` + running terminal check, `discard`/`deleteBranch`/`deleteOrigin` options)
  - [x] Support `removeWorkspace` + `workspaceRemoval` in `apps/daemon/src/commands/chat.ts` (for both `chat.delete` and `chat.setArchived`) and `apps/daemon/src/commands/index.ts`, including shared origin-deletion with stale-ref pruning and non-fatal warning return, and preserving archived sibling chats (`ready: false`, `chat.upserted`)
  - [x] Wire `services` into `GET /v1/chats/:id/workspace` in `apps/daemon/src/http/routes.ts`
  - [x] Update `packages/app/src/daemon/fixtureTransport.ts` for rich `ChatWorkspaceRemoval` and `chat.delete` / `chat.setArchived` options
  - [x] Update and expand tests in `packages/protocol/src/backendWorkspace.test.ts` and `apps/daemon/test/chat-workspace-removal.test.ts`

**Read**

- `apps/daemon/src/domain/workspaceRemoval.ts` — current `checkRemoval`, `removeChatWorkspace`, `busyChat`
- `apps/daemon/src/commands/workspace.ts` — `deleteLinkedOrigin` / `deleteConfirmedOriginBranch` authorization flow
- `apps/daemon/src/git/status.ts` — `resolveRef`
- `apps/daemon/src/git/nativePullRequest.ts` — `pullRequests.read`
- `apps/daemon/test/chat-workspace-removal.test.ts` — existing daemon tests

**Files**

- `packages/protocol/src/api.ts` — `ChatWorkspaceRemoval`, `ChatWorkspaceRemovalPullRequest`
- `packages/protocol/src/commands.ts` — `chatWorkspaceRemovalOptionsSchema`, `chat.delete`, `chat.setArchived`
- `packages/protocol/src/workspaceCapabilities.ts` — `WORKSPACE_CONTRACT_REVISION`
- `packages/protocol/src/backendWorkspace.ts` — `workspaceCommandRevision`
- `packages/protocol/src/backendWorkspace.test.ts` — revision & schema tests
- `apps/daemon/src/domain/workspaceRemoval.ts` — `workspaceRemoval`, `removeChatWorkspace`, integration & origin helpers
- `apps/daemon/src/domain/chats.ts` — `deleteChat` workspace cleanup for standalone/archived siblings
- `apps/daemon/src/commands/chat.ts` — async `chat.delete` & `chat.setArchived` handlers + origin deletion helper
- `apps/daemon/src/commands/index.ts` — `waitsWhen`, `waitsForAgent` for `chat.setArchived`
- `apps/daemon/src/http/routes.ts` — pass `pullRequests` & `terminals` into `workspaceRemoval`
- `packages/app/src/daemon/fixtureTransport.ts` — parity for `getChatWorkspaceRemoval`, `chat.delete`, `chat.setArchived`
- `apps/daemon/test/chat-workspace-removal.test.ts` — comprehensive daemon tests

**Done when:** Daemon inspection and `chat.delete`/`chat.setArchived` pass all new and existing protocol and daemon tests covering standalone worktrees, archived siblings, cherry-pick/squash/PR merges, open PRs, dirty discard, branch-keep vs branch-delete, and origin deletion.
**Verify:** `bun run test src/backendWorkspace.test.ts` in `packages/protocol` and `bun test test/chat-workspace-removal.test.ts --timeout 20000` in `apps/daemon`
**Evidence:** `packages/protocol`: `bun run test src/backendWorkspace.test.ts` (303/303 passed) and `bun run typecheck`. `apps/daemon`: `bun test test/chat-workspace-removal.test.ts --timeout 20000` (43/43 passed, including TOCTOU commit pinning, switched-branch checkout handling, and busy-vs-idle terminal checks) and `bun run typecheck`.

## Stage 3 — Adaptive Delete and Archive chat dialogs in the app

**Depends on:** Stage 1, Stage 2.
**Stage task:** `CLO-1184`
**Assignment:** Main orchestrator or `code` thread once Stages 1 & 2 finish.

**This stage:** Builds the shared chat-worktree removal UI and wires it into Delete chat and Archive chat (only when archiving the last active chat in a ready Clowdy worktree): 1 combined ON switch when safe, 2 OFF switches with dynamic warning `Alert` when obstacles exist, locked `Switch` with tooltip when blocked, silent `deleteOrigin` when Source Control Sync is ON, unused-chat prompt when a ready worktree exists, and i18n copy in `en`, `ru`, and `es`.

- [x] Complete
  - [x] Add localized UI copy in `packages/i18n/messages/desktop/{en,ru,es}.json` (no trailing periods on single-sentence UI text)
  - [x] Build shared `ChatWorktreeRemoval` component/hook (adaptive 1-vs-2 switches, locked switch with `disabledReason`, dynamic warning `Alert` for dirty/submodules/stranded/open PR/unmerged/base branch, Sync-aware origin messaging and `deleteOrigin` wiring)
  - [x] Update `packages/app/src/features/chats/deleteChat.tsx` (use shared controls, prompt unused chats when last active in a ready Clowdy worktree, refresh git/worktree caches, surface non-fatal warning toasts)
  - [x] Update `packages/app/src/features/chats/archiveChat.ts` and `useChatActions.ts` (instant 1-click with Undo normally; modal with shared controls when archiving the last active chat in a ready Clowdy worktree)
  - [x] Update and expand `packages/app/src/features/chats/deleteChat.test.ts` and `packages/app/src/features/chats/archiveChat.test.ts`
  - [x] Visually verify rendered dialogs and locked `Switch` in light and dark themes via fixture renderer + `apps/desktop/scripts/screenshot.ts`

**Read**

- `DESIGN.md` — modal, alert, and switch visual rules
- `packages/app/src/features/chats/deleteChat.tsx`, `archiveChat.ts`, `useChatActions.ts`
- `packages/app/src/features/worktrees/RemoveWorktreeDialog.tsx` — neighboring alert/switch patterns
- `packages/app/src/features/changes/gitAutoSync.ts` — `gitAutoSyncOf`

**Files**

- `packages/i18n/messages/desktop/en.json`, `ru.json`, `es.json` — new UI strings
- `packages/app/src/features/chats/chatWorkspaceRemoval.tsx` — create: shared adaptive worktree removal control and state used by both `deleteChat.tsx` and `archiveChat.ts` (cannot live in `deleteChat.tsx` without creating a circular or awkward dependency from `archiveChat.ts`)
- `packages/app/src/features/chats/deleteChat.tsx` — integrate shared control, unused-chat ready worktree check, cache refresh & warning toast
- `packages/app/src/features/chats/archiveChat.ts` — add modal path for last active chat in a ready Clowdy worktree
- `packages/app/src/features/chats/useChatActions.ts` — pass project state / wire archive modal smoothly
- `packages/app/src/features/chats/deleteChat.test.ts`, `archiveChat.test.ts` — full coverage of all modal modes and archive/delete flows

**Done when:** Both Delete chat and Archive chat (for the last active chat in a ready Clowdy worktree) render the adaptive 1-vs-2/locked switch UI with accurate warnings and Sync origin cleanup, passing unit tests and visual review.
**Verify:** `bun run test src/features/chats/deleteChat.test.ts src/features/chats/archiveChat.test.ts` in `packages/app`, plus screenshot inspection.
**Evidence:** `packages/app`: `bun run test src/features/chats/deleteChat.test.ts src/features/chats/archiveChat.test.ts src/daemon/transportParity.test.ts` (48/48 passed) and `bun run typecheck`. Visually inspected Delete obstacles (light), Delete locked (dark), and Archive safe (light) via fixture renderer + `screenshot.ts`, and adjusted switches-to-Alert spacing (`lg`) and multi-device `ProjectState` threading.

## Integrated verification and delivery

**Verify:**
- Focused tests across `packages/components`, `packages/protocol`, `apps/daemon`, and `packages/app`
- `bun run typecheck` and `bun run lint` across touched packages
- Visual screenshot review of locked `Switch` and Delete/Archive chat modals (light + dark)
- Independent `review` thread over the integrated diff
**Evidence:**
- `packages/components`: `bun run test src/Switch/Switch.test.tsx` (7/7 passed), `bun run typecheck`
- `packages/protocol`: `bun run test src/backendWorkspace.test.ts` (303/303 passed), `bun run typecheck`
- `apps/daemon`: `bun test test/chat-workspace-removal.test.ts --timeout 20000` (43/43 passed), `bun run typecheck`
- `packages/app`: `bun run test src/features/chats/deleteChat.test.ts src/features/chats/archiveChat.test.ts src/daemon/transportParity.test.ts` (48/48 passed), `bun run typecheck`
- `bunx biome check` on all 26 modified code/test files: 0 errors
- Independent `review` thread (`cht_01MB4BWA7SR1BVTSTVMSD7SXTH`) found 3 defects (TOCTOU branch deletion without commit pin, switched checkout branch mismatch, async `autoSync` race); all 3 fixed and covered by regression tests
- Visual review: inspected Delete obstacles (light), Delete locked (dark), and Archive safe (light) screenshots
- Note: Team GitHub `deleteLinkedOrigin` was not exercised against a live backend (owner native path, stale remote ref pruning, moved/unreachable `origin`, and non-owner refusal were tested in daemon tests); full monorepo `bun run test` was not run.
**Delivery:** Committed on `kachurun/capacitor-mobile-app` (Delivery policy: Keep here; `pr-attribution` enabled).
