# Tasks section overhaul (CLO-698)

> Keep this plan current during implementation. Check a stage only after its checks, review and commit.

**Goal:** the Tasks section (a tab of the right side panel) looks and behaves like a finished part of the app: design system components and tokens, one-line header at every width, half and wide sizes, a task opened over the list, Back that works, a List that stays fast with 1000+ tasks, a real filter, an archive that is a place with a way out, and label management.

**Origin:** the user's review of 2026-12-09 (autopilot night run, no questions possible) plus two audits and an advisor's answer, condensed in `research/audit.md`. This plan replaces the "Out of scope: redesign" of `.briefback/tasks-in-panel/plan.md`: the user has now asked for exactly that redesign, half width and Back included.

## Decisions (made by the orchestrator in autopilot; each is an assumption the user can revert)

1. **Half width allowed.** `tasks` leaves `FULL_TABS`; Tasks follows the panel's expand/restore like Files, Docs and Changes, including the `windowFitsHalf` rule (too narrow a window → it covers the chat, reason `'window'`). With no stored choice the section opens wide, as it does today (the board is its main view; the user asked to allow half, not to change the default).
2. **The section adapts with container queries** on the screen root, never the window width. The header is one row at every width: title or breadcrumb (truncates first) on the left; on the right Display, search, Filter, a "…" menu, "+ Task", and the panel's X, always the last item at the right edge of the section. Narrow: search collapses to an icon button that expands into the field; Display and Filter become icon-only (Filter keeps a count badge); "+ Task" becomes icon-only with its tooltip.
3. **Display popover replaces the two pressed toggles.** It holds the Board/List segmented control and a "Show sub-tasks" switch (board only; disabled with its reason in List). The "Sub-tasks" and "Archive" pressed-state toggle buttons are deleted.
4. **Archive is a sub-page**, opened from the header's "…" menu ("Archived tasks"). The header then shows the breadcrumb `Tasks › Archive` (the "Tasks" crumb is the way out), keeps search when the archive supports it, drops "+ Task" and Display, keeps the X. Esc on the archive page (when nothing else takes it) and Back also leave it. Drag-to-archive on the board stays.
5. **A task opens over the list, never beside it.** When the section is at least ~720px wide, the task is a sheet anchored to the right edge below the section header: `min(32rem, 60%)` wide, full remaining height, `--color-surface-float`, the float shadow token, squircle radius on its left corners; the list does not reflow. Clicking another card swaps the sheet's task; Esc or a click on empty list space closes it. Narrower than ~720px the same panel replaces the list as a page, with the breadcrumb ending in the task key as the way back. No docked split anywhere.
6. **Opening a task never changes the scope.** The detail shows its sub-tasks; "Open as board" (the scope action, one name and icon everywhere: card roll-up chip, the detail's "…" menu) scopes into it with the breadcrumb `Tasks › CLO-177`. `ScopeHeader` stops duplicating the breadcrumb's create action.
7. **Back/Forward steps:** Tasks opened, Tasks closed, scope changed, archive shown, task opened, task closed. Not steps: view, show sub-tasks, filter, search, cursor. `NavSnapshot` gets one field, `tasks: { scope, archive, taskId } | null`, non-null only while the panel is open on the Tasks tab, so other tabs never enter history; restoring `null` closes the panel only when it shows Tasks. Each move is one MobX action (one entry). State-fixing effects (`Screen.tsx` turning the archive off for a backend that cannot archive) must not record an entry. J/K moving the open task must not add an entry per key (replace the current entry or leave the open task out while it follows the cursor).
8. **Task detail composition** (fills its container; the container owns position and chrome):
   - Sticky head, one row: key chip (copies the key), spacer, "…" menu (Copy key, Open as board when it has sub-tasks, Open in <backend> link, Archive or "Cancel and archive", Delete with confirm), Close. Once the big title scrolls away, a one-line condensed title fades into the head.
   - Body: big editable title; a compact property grid with no section headings (label column + value): Status (select), Assignee, Labels (chips with removal inside the chip + an add button), Parent, Dependencies; checklist chip with the title. Then Description (white float plate, compact one-row toolbar shown while editing), Sub-tasks (shared list rows, roll-up, "New sub-task" as the last row), Chats and Results (hidden when empty and nothing runs), References, Work locations (hidden when empty), then Activity and Comments (avatars; composer one row, grows on focus; edit/delete in a row "…" menu).
   - Footer: only "Start in new chat" (primary), with the blocked reason as its disabled reason. Archive and Delete keep their hotkeys.
9. **Rows use the shared List components** (`GridList`/`GridListItem`, `RowControls`, `RowActionButton`, shared sliding hover), in the detail, the tree list and the archive. Extend `packages/components` when they lack something.
10. **List view:** a virtualized tree of shared list rows, no column header: `[fold] [status icon] KEY Title [checklist/roll-up/labels chips] … [assignee] [agents]`, trailing metadata hidden by container width. Must stay smooth with 1000+ tasks: typing in search under ~50 ms per key at 1000 tasks in List, keyboard cursor reveal works for rows that are not rendered.
11. **Filter:** no Agent facet. Facets: Status, Assignee (Me, Unassigned, then members when the Space has them), Labels (color dots). Built from shared list components (multi-select ListBox or Menu with checkable items) in a popover, counts per option, "Clear filters" when something is on; the Filter button shows how many filters are on.
12. **Labels can be managed:** a "Manage labels" item in the header's "…" menu opens a dialog listing the Space's labels (color, name, how many tasks) with create, rename, recolor and delete (confirm), reusing `LabelForm`. The picker keeps type-to-create and tells it in its empty state.
13. **Archive view:** shared list rows grouped by archive day (one heading per day, not per batch), the key, title, labels and status together on the left, the tree with the parent's chevron, Restore always reachable (row "…" menu or a visible button on the top row of a batch), no redundant footer count (keep only a "Showing N of M" paging hint).
14. Copy follows AGENTS.md: single phrases have no final period; no middle dots; one wording per action ("New sub-task" everywhere, "Open as board").

## Contracts between stages (fixed before work starts)

- `DetailPanel` (`features/tasks/DetailPanel.tsx`) fills its container (width and height 100%, no own width, no left border, no outer radius or shadow) and keeps its current props. It closes itself with `nav.openTask(null)` as now. `ArchivedPanel` and `OpeningTask` follow the same contract. The container in `Screen.tsx` (stage 1) owns sheet vs page placement and chrome.
- `FilterPopover` props become `{ filter, onChange, statuses, isOpen, onOpenChange, compact?: boolean }`; it reads labels and members itself from the project (`useProjectState`). `compact` makes its trigger icon-only. `TaskFilter` in `taskView.ts` drops `agents` and gains `labelIds: readonly string[]`; `NO_FILTER`, `isFiltering`, `filterTasks` keep their names. `agentOptions` is deleted (stage 1 stops calling it).
- `ArchiveView` keeps its props `{ statuses, openId, onOpen }`; it gains an optional `query?: string` that stage 1 passes from the header search on the archive page (stage 4 decides whether the daemon's archive read supports a query; if not it filters the loaded rows).
- `openManageLabels({ root, project }): void` is exported from a new `features/tasks/ManageLabelsDialog.tsx` (stage 4). Stage 1 calls it from the "…" menu.
- `ArchiveView`, `TaskList`, `Board` keep their current props unless a stage owns both sides.

## Stages (run in parallel, each in its own worktree branched from this branch; the orchestrator merges)

- [x] **Stage 1 — Shell, layout and navigation** (CLO task below). Owns: `stores/UiStore.ts` (side panel and tasks parts), `stores/NavHistory.ts` and its tests, `features/sidePanel/**`, `features/tasks/Screen.tsx`, `Screen.module.css`, `TasksHeader.*`, `ScopeHeader.*`, `ScopeEmpty.tsx`, `TasksUnavailable.*`, `useTasksScope.ts` only for the archive/scope navigation (not perf), `taskCommands.ts`, `taskNav.ts`, `commands.ts`, `Screen*.test.tsx`, `screenHarness.tsx`, new `DisplayPopover.*`, `TasksMoreMenu.*`. Decisions 1–7.
- [x] **Stage 2 — Task detail redesign.** Owns: `DetailPanel.*`, `DetailSections.*`, `EditableText.*`, `DescriptionField.*`, `descriptionSave.ts`, `MarkdownPlate.*`, `LabelsSection.*`, `LabelChips.*`, `LabelPicker.*`, `AssigneeSection.tsx`, `ParentRow.*`, `SubtasksSection.*`, `DependencyList.*`, `LocationsSection.*`, `ReferencesSection.*`, `ReferencePicker.tsx`, `CommentsSection.*`, `Comment.*`, `CommentEditor.*`, `ArchivedPanel.*`, `OpeningTask.*`, `TaskChips.*`, `status.*`, `packages/components/src/MarkdownEditor/**`, a new shared avatar if needed, and their tests. Decisions 8, 9, 14.
- [x] **Stage 3 — List, board, filter and performance.** Owns: `TaskList.*`, `Board.*`, `TaskCard.*`, `ArchiveDropTarget.*`, `taskView.ts`, `taskTree.ts`, `scopeView.ts`, `useTasksScope.ts` for memoization only, `FilterPopover.*`, `packages/components/src/List/**` and `packages/components/src/Table/**` if they need extending, and their tests. Decisions 9–11.
- [x] **Stage 4 — Archive view and label management.** Owns: `ArchiveView.*`, `archiveBatches.ts`, `useArchivedTasks.ts`, `archiveActions.ts`, `archiveRules.ts`, `ArchiveMenu.tsx`, `useArchiveMenu.tsx`, `LabelForm.*`, new `ManageLabelsDialog.*`, `taskLabels.ts`, and their tests. Decisions 12, 13.

Shared files with two owners: `useTasksScope.ts` (stage 1 navigation, stage 3 memoization: stage 3 edits only the computation of `content`/`keep`/`notesOf`, stage 1 only scope/archive handling). Anything else a stage needs outside its list goes into its report.

## Checks

- Each stage: `bun run lint` and `bun run typecheck` in `apps/desktop` (and `packages/components` when touched), the Vitest files of what it changed (`bunx vitest run <files>` in the package), screenshots with `tools/shot.sh` at 1100 and 1440 wide (and 700 for half width) of its own surfaces.
- Integration (orchestrator): merge, lint, typecheck, the desktop tests of `features/tasks`, `features/sidePanel`, `stores`; screenshots of every surface; perf with `tools/perf.sh` + `tools/mk3.js` at 1000 tasks.

## Tools

`tools/shot.sh <name> <width> <height> '<js>'` with `REPO=<checkout root> PORT=<dev server port> SHOTS=<dir>`: opens the Tasks tab on the fixture renderer, exposes `window.__ui` (project UI store) and `window.__ps` (project state), runs the JS, saves `<name>.png` and a 1440-wide `<name>-s.png`. `tools/perf.sh` + `tools/mk3.js` (replace `NNN` with the count and `MODEV` with `board` or `list`) create tasks through the fixture transport and time search keystrokes. Start the fixture renderer per `apps/desktop/AGENTS.md` ("Checking the UI without a person") with your own port and `CLOWDY_VITE_CACHE_DIR`.

## Landed (2026-12-09)

- Stage 1 (CLO-700): `bbe5b3ff2`, merge `d5d8fe9a7`. Stage 2 (CLO-701): `52a246961`, `e4ad4adb1`, merge `264fb601d`. Stage 3 (CLO-702): `44de660be`, `566ec8ca7`, `4a1769b7d`, `2096369de`, `498252181`, `73b93a466`, merge `bdac0a8a8`. Stage 4 (CLO-703): `20087d47a`, `739ef3eb9`, merge `85c3f6ae3`.
- Integration: polish `d5cbe2cd8`, `d1c38b913`, `001b9c6cb`; tests `fee2a0b69`; archive regression `27400b314`; review fixes `fbc376a4e`, `27e503461`, `6c637ab16`, `aa6d3344e`, `bd5dccb01`, `7ff776941`.
- Checks at `001b9c6cb`: desktop lint, typecheck exit 0; Vitest tasks/sidePanel/stores/shell 78 files, 1620 tests exit 0; components test exit 0. List search at 1018 tasks 40–54 ms per key (was ~5 s), Board→List 61–100 ms (was ~800 ms). Back/Forward walked open Tasks → task → scope → archive and back. End/Home/J reveal rows of the virtualized list at 1018 tasks.

## Left

- Not run in the real Electron app or against a real daemon or backend Space (fixture renderer only); Windows not checked.
- "Task updated" in Activity has no actor (the model does not store who updated).
- Empty References and Results sections still show their empty line; the plan wanted them hidden or behind one "Add" menu.
- Dependencies keep a full-width select as their add control.
