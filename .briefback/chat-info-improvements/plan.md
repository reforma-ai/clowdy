# Chat Info improvements

> Keep this plan current. Complete a stage only after verification, review and commit.

**Goal:** Give each worktree a durable comparison base and make Info explain its workspace and branch changes.
**Approach:** Store an explicit comparison choice separately from the worktree's creation base. Use it in Git reads and writes, then present the resulting facts and branch lists in both Info surfaces.

**Decisions**

- The choice belongs to the worktree and is shared by its chats. The main folder keeps its configured base as a fallback to an existing PR base hint, as before; its settings remain separate and the worktree picker is not offered there.
- Comparison, update and new PR creation use that choice. Existing PRs are never retargeted, and their cached base must not override an explicit choice.
- Info shows Parent only for subthreads, separates workspace type and folder, names the comparison base and its divergence independently of upstream push and pull, and identifies PRs with GitHub's mark.
- Branch commits and files appear after Tasks and Agents; overview rows scroll there, file rows open Changes. Uncommitted and last-run scopes remain distinct.
- Do not attach arbitrary PRs or restart the running app.

**Reuse:** `mergeBaseOf` and `readBase` in `apps/daemon/src/git/status.ts`; worktree records in `apps/daemon/src/db/workspaces.ts`; `PlaceFacts` in `apps/desktop/src/renderer/features/changes/gitFacts.ts`; Info content in `apps/desktop/src/renderer/features/chats/SummaryContent.tsx`.

## Stage 1 — Workspace facts in Info

**Depends on:** None.

**This stage:** Present parent, workspace type, folder, branch, base and both kinds of divergence without changing Git operations. Identify pull requests while retaining their state and checks.

- [x] Complete
  - [x] Facts and parent navigation work in both Info surfaces, including unavailable values
  - [x] PR rows show GitHub and retain state and checks

**Files**

- `apps/desktop/src/renderer/features/chats/SummaryChanges.tsx` — workspace facts
- `apps/desktop/src/renderer/features/chats/SummaryEnvironment.tsx` — parent and folder rows
- `apps/desktop/src/renderer/features/chats/SummaryBlocks.tsx` — PR identity
- `apps/desktop/src/renderer/features/chats/SummaryBlocks.test.tsx` — observable behavior

**Done when:** Both surfaces distinguish parent, workspace, base and upstream facts correctly.
**Verify:** `bunx vitest run src/renderer/features/chats/SummaryBlocks.test.tsx src/renderer/features/chats/ChatSummaryColumn.test.tsx` in `apps/desktop`.
**Commits:** `cec8f87a` — workspace facts and PR mark. Checked: focused Info tests, 105 passed; desktop typecheck and Biome passed. Combined checks: isolated Electron fixtures at 093b89ec and 9f002917, plus integrated affected gate at 34df9cf6, passed. Physical keyboard focus restoration and a live daemon were not verified.

## Stage 2 — Persisted comparison choice

**Depends on:** None.

**This stage:** Add an explicit worktree comparison setting without changing the stored creation base used for removal checks. Add a Changes picker and propagate updates to all chats sharing the worktree. Resolve missing explicit refs as unavailable rather than falling back silently. Apply the same selected base to reads, updates and new PR creation, preserving fresh-ref checks and existing PRs.

- [x] Complete
  - [x] Independent persistent choices for worktrees and main folder
  - [x] Explicit choice wins over PR hint and remains visible when unavailable
  - [x] Update and new PR target use the choice and reject stale state

**Files**

- `apps/daemon/src/db/workspaces.ts` and migrations — persist separate comparison base
- `apps/daemon/src/git/status.ts`, `apps/daemon/src/git/remote.ts`, `apps/daemon/src/git/createPullRequest.ts`, `apps/daemon/src/http/routes.ts` — consistent base and safe writes
- `packages/protocol/src/commands.ts`, `packages/protocol/src/domain.ts` — setting contract
- `apps/desktop/src/renderer/features/changes/ChangesToolbar.tsx` and transport — select and refresh base
- `apps/daemon/test/git-changes.test.ts`, `apps/daemon/test/git-create-pull-request.test.ts`, `apps/daemon/test/git-remote.test.ts` — real Git safety and persistence

**Done when:** Separate places retain their choices across restart and all operations use the same selected ref without changing existing PRs.
**Verify:** Focused daemon Git tests and Changes UI tests, plus real Git scenarios across three places.
**Commits:** `436907e2` — persisted comparison choice. Checked: daemon Git and PR tests 80 passed, update-race and restart persistence tests passed, Changes and facts tests 68 passed, typechecks and Biome passed; Electron fixture picker at 850px selected origin/dev. Not checked: live GitHub; full remote suite after final changes.

`0796d445` — restore main-checkout PR hint precedence; keep the picker worktree-only. Checked: focused real Git status/changes/update and worktree choice tests, Changes tab tests, typechecks and scoped Biome passed. Not checked: live GitHub or revised toolbar in Electron.

## Stage 3 — Branch lists in Info

**Depends on:** Stage 2.

**This stage:** Use the existing branch status and changes facts for expandable commit and file lists after Tasks and Agents. Overview rows scroll to the lists, while a file opens its branch diff; keep uncommitted and last-run navigation.

- [x] Complete
  - [x] Lists, counts, truncation and unavailable states agree
  - [x] Scroll, expand and file navigation work in column and popover with keyboard and narrow layouts

**Files**

- `apps/desktop/src/renderer/features/chats/SummaryContent.tsx`, `SummaryChanges.tsx` — sections and navigation
- `apps/desktop/src/renderer/features/chats/SummaryBlocks.module.css` — compact list styling
- `apps/desktop/src/renderer/features/changes/PlaceChanges.ts` — existing file navigation
- `apps/desktop/src/renderer/features/chats/SummaryBlocks.test.tsx` — interactions

**Done when:** Both Info surfaces expose the branch's commits and files against the chosen base and preserve the other scopes.
**Verify:** Focused Info tests and isolated Electron interaction checks.
**Commits:** `093b89ec` — Info branch lists. Checked: 147 focused tests, desktop typecheck and Biome passed; isolated Electron fixture expanded and scrolled in the popover, and the column opened a branch diff. Not checked: real Git through Electron or physical keyboard interaction.

## Integrated verification

At `34df9cf6` on macOS arm64, `bunx turbo run build lint typecheck test --affected --concurrency=1 --output-logs=errors-only` exited 0 (30 tasks, 21 cached). The only unrelated untracked item was `.briefback/test-speed/`. Independent checks at `9f002917` exercised the worktree picker in an isolated Electron fixture and passed the affected gate. Synthetic interaction covered the narrow Info popover, scrolling and file navigation. Not checked: live GitHub PR creation or preservation, a real daemon through Electron, and physical keyboard focus restoration.
