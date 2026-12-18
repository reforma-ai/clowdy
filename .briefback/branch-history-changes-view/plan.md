# Branch History in Changes

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Show paginated, searchable branch commit history with author/co-author avatars in the Changes scope selector, alongside a commit detail header, collapsible file filter, and stacked branch/base controls in the Source control sidebar.
**Approach:** Extend `@clowdy/protocol` and `apps/daemon` with a paginated/searchable `git/history` endpoint, per-commit metadata (`authorEmail`, `coAuthors`, `body`) on `GitCommit`/`GitChanges`, and a cached `git/avatar` proxy (GitHub noreply + Gravatar). Then update `apps/desktop`'s Changes tab to render the searchable paginated scope selector, commit detail header with prev/next navigation, toggled file filter, and `Source control` sidebar with stacked branch and comparison base controls.

**Decisions**

- Keep the commit list inside the Changes scope selector with two sections when ahead of base (`Branch commits` for `base..HEAD`, then `History` starting from `mergeBase`), or `History` from `HEAD` when no base or not ahead; support pagination and search (`subject`, `author`, `sha`).
- Resolve commit avatars through the local daemon (`GET /v1/git/avatar`) using `users.noreply.github.com` (`avatars.githubusercontent.com/u/<id>` or `github.com/<login>.png`) and SHA-256 Gravatar fallback, keeping Electron's `img-src 'self' data: blob:` CSP intact; render Clowdy's built-in mark for `noreply@clowdy.app` and initials fallback otherwise.
- Move the file filter input behind a Search button in `ChangesToolbar` and show a commit header (subject, body, authors/avatars, relative time, copyable SHA, prev/next buttons) when a commit scope is active.
- Title `ChangesSidebar`'s header `Source control` and place `BranchPicker` above a linked `ComparisonBasePicker` row with an arrow indicator right below the header.

**Reuse:** `PickerPopover` (`apps/desktop/src/renderer/shared/PickerPopover.tsx`), `Avatar` (`packages/components/src/Avatar`), `ComparisonBasePicker`, `BranchPicker`, `PlaceChanges`, `placeChanges` (`apps/daemon/src/git/changes.ts`), `readBase` / `mergeBaseOf` (`apps/daemon/src/git/status.ts`).

## Out of scope

- Dedicated 3-pane layout or separate History tab outside the scope selector.
- Remote GitHub GraphQL avatar lookups per commit when email-based resolution suffices.

## Stage 1 — Protocol, Git History & Avatar Endpoints

**Depends on:** None.

**This stage:** Add author email, co-authors, and commit body metadata to Git commit contracts, implement paginated and searchable `GET /v1/projects/:id/git/history`, include commit detail in `GET /v1/projects/:id/git/changes` for `commit:<sha>` scopes, and add a cached `GET /v1/git/avatar` image proxy in `apps/daemon` with socket/workspace route registration.

- [x] Complete
  - [x] Extend `GitCommit`, `GitHistoryResult`, `GitChanges` (`commit` field on `commit:<sha>`), `ROUTES`, and `backendWorkspace` route shapes in `packages/protocol`
  - [x] Extend `parseCommits` in `apps/daemon/src/git/status.ts` with `authorEmail` and `coAuthors` parsed from `Co-Authored-By` trailers
  - [x] Implement `placeHistory` in `apps/daemon/src/git/history.ts` (paginated by pinned commit ref + offset, searchable by message/author/sha) and populate `commit` on `commit:<sha>` in `apps/daemon/src/git/changes.ts`
  - [x] Implement `readGitAvatar` in `apps/daemon/src/git/avatar.ts` (GitHub noreply + Gravatar with bounded cache, inflight dedup, image validation, injectable `fetch`)
  - [x] Wire `/git/history` and `/git/avatar` in `apps/daemon/src/http/routes.ts` and `interactive-socket.ts`, plus `apps/daemon/test/` coverage

**Read**

- `packages/protocol/src/git.ts` — existing `GitCommit`, `GitChanges`, `GitScope` contracts
- `apps/daemon/src/git/status.ts` — `parseCommits`, `mergeBaseOf`, `gitRead` helpers
- `apps/daemon/src/git/changes.ts` — `placeChanges` and `commit:<sha>` handling
- `apps/daemon/src/http/interactive-socket.ts` and `packages/protocol/src/backendWorkspace.ts` — route admission rules

**Files**

- `packages/protocol/src/git.ts` — `GitCommitAuthor`, `GitCommit`, `GitHistoryResult`, `GitChanges`
- `packages/protocol/src/api.ts` — `ROUTES.projectGitHistory`, `ROUTES.gitAvatar`
- `packages/protocol/src/backendWorkspace.ts` — `git-history` route shape
- `apps/daemon/src/git/status.ts` — `parseCommits`, `readCommit` helper
- `apps/daemon/src/git/history.ts` — create: paginated/searchable history log reader (`placeHistory`)
- `apps/daemon/src/git/avatar.ts` — create: cached raster avatar fetcher (`readGitAvatar`)
- `apps/daemon/src/git/changes.ts` — attach `commit` detail for `commit:<sha>` scope
- `apps/daemon/src/http/routes.ts` — register `/v1/projects/:id/git/history` and `/v1/git/avatar`
- `apps/daemon/src/http/interactive-socket.ts` — admit `GET /v1/projects/:id/git/history`
- `apps/daemon/test/git-history.test.ts` — create: history pagination, search, co-authors, commit detail, avatar proxy tests

**Done when:** `bun test apps/daemon/test/git-history.test.ts apps/daemon/test/git-changes.test.ts apps/daemon/test/git-status.test.ts` and protocol tests pass, returning paginated/searchable commits with authors/co-authors and cached avatars.
**Verify:** `bun test test/git-history.test.ts test/git-changes.test.ts test/git-status.test.ts` (in `apps/daemon`) and `bun run test` (in `packages/protocol`).
**Commits:** None yet.

## Stage 2 — Desktop Transport, History Picker, Commit Header, Collapsible Filter & Sidebar Layout

**Depends on:** Stage 1.

**This stage:** Wire `getGitHistory` and `getGitAvatar` through `Transport`, `HttpTransport`, `FixtureTransport`, and `GitAvatarsStore`. Replace the `ChangesToolbar` scope `Select` with a searchable, paginated `ScopePicker` showing stacked commit avatars, authors, relative time, and SHA; move the file filter behind a toolbar Search toggle; add a commit detail header with prev/next navigation above diffs; and update `ChangesSidebar` to show `Source control` in the header with stacked branch and linked comparison base pickers below it.

- [x] Complete
  - [x] Add `getGitHistory` / `getGitAvatar` to `Transport`, `HttpTransport`, `interactiveRoutes.ts`, and `FixtureTransport` (with realistic fixture commits & co-authors)
  - [x] Add `GitAvatarsStore` and `CommitAvatars` component (Clowdy mark for `noreply@clowdy.app`, daemon `blob:` avatar for GitHub/Gravatar, initials fallback)
  - [x] Replace `ChangesToolbar` scope dropdown with searchable, paginated `ScopePicker` (`Branch commits` + `History` sections), and toggleable file filter behind a Search icon button
  - [x] Add commit detail header in `ChangesView`/`ChangesToolbar` when a commit scope is active (subject, expandable body, avatars/authors, copyable SHA, prev/next commit buttons)
  - [x] Update `ChangesSidebar` header to `Source control` and render stacked branch + arrow + comparison base pickers below the header (and keep `RemoteMenu` comparison base entry in sync)
  - [x] Add/update i18n strings (`packages/i18n/messages/desktop/{en,ru,es}.json`) and update/add tests in `apps/desktop/src/renderer/features/changes/` and `daemon/`

**Read**

- `apps/desktop/src/renderer/features/changes/ChangesToolbar.tsx` — current scope `Select`, filter, and `Summary`
- `apps/desktop/src/renderer/features/changes/ChangesSidebar.tsx` and `RemoteMenu.tsx` — sidebar header and `ComparisonBasePicker` trigger
- `apps/desktop/src/renderer/shared/PickerPopover.tsx` — searchable list popover & `onQueryChange`
- `apps/desktop/src/renderer/stores/ProjectIconsStore.ts` — pattern for `blob:` image caching store

**Files**

- `apps/desktop/src/renderer/daemon/transport.ts`, `httpTransport.ts`, `interactiveRoutes.ts`, `fixtureTransport.ts`, `fixtureGitBranches.ts`, `config.ts` — `getGitHistory` & `getGitAvatar`
- `apps/desktop/src/renderer/features/changes/gitAvatars.ts` — create: cached `blob:` avatar store per transport
- `apps/desktop/src/renderer/features/changes/CommitAvatars.tsx` (+ `.module.css`) — create: stacked 14px commit author/co-author avatars
- `apps/desktop/src/renderer/features/changes/ScopePicker.tsx` (+ `.module.css`) — create: searchable paginated scope & commit history popover
- `apps/desktop/src/renderer/features/changes/CommitHeader.tsx` (+ `.module.css`) — create: selected commit header with full message, authors, SHA copy, prev/next navigation
- `apps/desktop/src/renderer/features/changes/ChangesToolbar.tsx` (+ `.module.css`) — wire `ScopePicker`, search toggle button for file filter, `CommitHeader`
- `apps/desktop/src/renderer/features/changes/ChangesSidebar.tsx` (+ `.module.css`) and `RemoteMenu.tsx` — `Source control` header + stacked branch/base controls
- `apps/desktop/src/renderer/features/changes/PlaceChanges.ts` — manage paginated/searchable history state & commit detail lookup
- `apps/desktop/src/renderer/features/changes/changeScopes.ts` — helper for commit notes/labels and sections
- `apps/desktop/src/renderer/shared/PickerPopover.tsx` — optional `clientFilter={false}` / `onEndReached` or load-more footer support
- `packages/i18n/messages/desktop/{en,ru,es}.json` — new UI strings
- `apps/desktop/src/renderer/features/changes/ChangesTab.test.tsx`, `PlaceChanges.test.ts`, `ChangesRemote.test.tsx` — tests for history pagination/search, avatars, collapsible filter, commit header, stacked branch/base

**Done when:** Focused Vitest suites in `apps/desktop` (`ChangesTab.test.tsx`, `PlaceChanges.test.ts`, `BranchPicker.test.tsx`, `gitAvatars.test.tsx`, `interactiveSocket.test.ts`), `apps/daemon` git tests (`git-history.test.ts`, `git-changes.test.ts`), `packages/protocol` tests, touched-package `typecheck`, and `bun run lint` pass.
**Verify:**
- `cd packages/protocol && bun run test` (14 files, 422/422 passed)
- `cd apps/daemon && PATH="/usr/bin:$PATH" bun test test/git-history.test.ts test/git-changes.test.ts --timeout 20000` (77/77 passed)
- `cd apps/desktop && bunx vitest run src/renderer/features/changes/ChangesTab.test.tsx src/renderer/features/changes/PlaceChanges.test.ts src/renderer/features/changes/BranchPicker.test.tsx src/renderer/features/changes/gitAvatars.test.tsx src/renderer/daemon/interactiveSocket.test.ts` (5 files, 227/227 passed)
- `bun run lint` (passed across 13 packages + root) and `bunx turbo run typecheck --filter=@clowdy/protocol --filter=@clowdy/daemon --filter=@clowdy/desktop --filter=@clowdy/i18n --filter=@clowdy/components` (passed; unrelated `@clowdy/web` missing `@clowdy/styles/auth-layout` pre-existing)
**Commits:** Current branch commit (`kachurun/branch-history-changes-view`).
