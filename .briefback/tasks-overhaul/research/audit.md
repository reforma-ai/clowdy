# Tasks section audit (2026-12-09)

Two read-only audits on the fixture renderer (1100 and 1440 wide) plus the user's own report. Paths are under `apps/desktop/src/renderer/features/tasks/` unless given.

## Task detail panel

- **D1 Toolbar wraps.** The description toolbar needs ~382px + padding, the panel has ~353px (`DetailPanel.module.css` fixes 25rem); `packages/components/src/MarkdownEditor/MarkdownEditor.module.css` allows `flex-wrap`. Fix: compact toolbar mode in the shared editor (fewer separators, Quote/Code block/Link into a "More" menu, or toolbar only while focused), no wrap. The comment composer repeats the full toolbar (`CommentEditor.tsx`): use a toolbar-less composer.
- **D2 Editors transparent.** `MarkdownPlate.module.css` sets only a border; the editor root has no background. Use `--color-surface-float`; check `pre` and `th` colors on white. The plain-text fallback uses a filled Textarea, inconsistent.
- **D3 Horizontal scroll.** Negative `margin-inline` on hand-built rows (`DetailSections.module.css`, `DependencyList.module.css`, `ReferencesSection`, `SubtasksSection`, `ParentRow.module.css`) and on the title (`EditableText.module.css`, `width: calc(100% + 16px)`) overflow `.body`, whose `overflow-y: auto` makes x scroll too.
- **D4 Key chip pinned, title scrolls away** (`.head` outside `.body`).
- **D5 Comments:** no avatar, bold author, blue agent link vs "You", hover-only xs Edit/Delete at opacity 0 (`Comment.tsx`, `CommentsSection.*`). No shared Avatar exists; desktop has `stream/AgentAvatar.tsx`, `ProviderIcon`, `AgentMark`.
- **D6 Hand-built rows everywhere** (Chats, Results, Dependencies, References, Sub-tasks, Parent) instead of shared `GridList` + `RowControls`/`RowActionButton`; remove buttons at opacity 0.
- **D7 Work locations unstyled** (`LocationsSection.*`): raw `details/summary`, xs bordered buttons with chat titles, "Chat unavailable", always shown even when empty, polls every 10 s.
- **D8 Labels:** created only by typing a new name in the picker (`LabelPicker.tsx`); rename/recolor/delete behind a pencil per picker row (`LabelForm.tsx`); no management place; floating xs X per chip on the task (`LabelsSection.tsx`); "Add label" on its own row under "No labels".
- **D9 Section order arbitrary**, each property a heading + "No …" line + a button row; "Open sub-tasks" duplicated with the Sub-tasks section.
- **D10 Panel fixed 25rem** and squeezes the board.
- **D11 Description:** toolbar always visible, saves on blur only.
- **D12 Title and status:** lone status Select under the title, checklist chip between.
- **D13 Footer:** Start, "Cancel and archive", danger "Delete" wrapping in one row; Delete reads as text.
- **D14 Latest activity** heading with no entries; generic Box icon, "Task updated" with no actor.
- **D15 Inconsistent words and sizes:** "Change", "Set parent", "Add label", "Add file or folder", "Add dependency…", "New sub-task"; xs/sm/md mixed.
- **D16 Results** almost always "Nothing yet…": hide when empty and nothing runs.
- **D17 Parent row** hand-built `.open` button.
- **D18 Loading states** differ between comments and results.

## Section shell

- **S1 Detail panel is a flex sibling of the board** (`Screen.tsx`, `Screen.module.css`), stealing 400px; cards clip at its edge.
- **S2 Header wraps to 3–4 lines; X lands mid-screen** (`TasksHeader.module.css` wraps `.header` and `.toolbar`; search fixed 14rem; `ClosePanelButton` is the last wrapping toolbar item; no container queries).
- **S3 List dies at ~700 tasks (measured):** one search keystroke in List 2.7 s at 718 tasks (337 ms at 168); Board→List 605 ms. Causes: no virtualization (`TaskList.tsx` mounts every Table row); rows rebuilt every render on purpose, defeating the collection cache; `scopeContent`/`filterTasks`/`notesOf` recomputed every render without memo (`useTasksScope.ts`); per row `tree.rollUp` walks all descendants and sorts (`taskTree.ts`), `parseChecklist` per row (`scopeView.ts`); `descendantsOf(scope)` twice for `total`; `TaskTree.rows` sorts twice per task; `groupByStatus` copies the array per push, O(n²) (`taskView.ts`).
- **S4 List header** sticky with a translucent `--color-secondary-muted-light` background (`packages/components/src/Table/Table.module.css`), rows show through; empty Assignee and Agents columns take 20rem; `min-width: 48rem` forces horizontal scroll; chevron gap indents every title; Table rows lack the shared sliding hover.
- **S5 Filter:** checkbox columns; Agent facet lists every run ever linked (thousands; long names wrap beside truncated status pills); no Labels facet (`FilterPopover.tsx`, `taskView.ts` `agentOptions`).
- **S6 Archive and Sub-tasks are single-item `ToggleButtonGroup`s** with a pressed state (`TasksHeader.tsx`); archive mode shows only its title and the same toggle, no way back.
- **S7 Archive view:** groups by exact `archivedAt` ms, labelled by `formatAgo` that collapses to the day after a week, so "Archived Nov 29" repeats (`archiveBatches.ts`, `ArchiveView.tsx`); fixed status and action columns push metadata to the far right; redundant "9 archived tasks" footer; hand-built `ul/li/button` rows; Restore at opacity 0; child rows do not show their parent.
- **S8 Forced full width and no Back:** `UiStore.ts` `FULL_TABS = ['tasks']`; `NavHistory` ignores the side panel; opening a task anywhere opens the covering section.
- **S9 Labels** have no management place; the create dialog has no label field; the filter has no label facet.
- **S10 Board:** every card mounted, `TaskCard` not memoized; 718 cards switch in 180–440 ms, ~40 ms per keystroke: acceptable but grows.
- **S11 Scope header duplicates the breadcrumb** (key, title, status, its own create button alongside "+ Sub-task").
- **S12 Copy:** "Sub-task" vs "New sub-task"; "Archived 2 days ago" vs "Archived Nov 29".

## Perf baseline (fixture transport, 1280×800)

| Case | 118 tasks | 718 tasks |
| --- | --- | --- |
| Board → List | 152 ms | 605 ms |
| List → Board | 54 ms | 180 ms |
| Search keystroke in List | 337 ms (168 tasks) | 2742 ms |
| Search keystroke in Board | ~12 ms | 40 ms |
| Board with sub-tasks on | — | 281–440 ms |

## Advisor (layout and navigation)

Recorded as decisions 1–8 in `../plan.md`. Traps it named for history: the effect in `Screen.tsx` that turns the archive off for a backend without archive would record a phantom entry and wipe Forward; `openTask` sets task, scope and archive together and must stay one action; the scope getter turns an archived scope into null, so record the resolved value and make `#exists`/`#availableInProject` know deleted or archived tasks; J/K moving the open task must not make an entry per key; picking a chat closes a covering panel, and the chat change and panel close must be one entry.
