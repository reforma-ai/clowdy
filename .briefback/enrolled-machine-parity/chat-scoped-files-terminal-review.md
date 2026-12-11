# Files, Docs and Terminal review

Review against HEAD ec5400a2f plus shared uncommitted changes, 2026-12-11. Scope: remote Files/Docs/Terminal, workspaceTarget and changed file-manager files. This review is incomplete and does not establish integration safety.

## Finding

Overlapping scopes for the same authenticated place can lose dirty drafts. `ChatWorkspaceScope` creates a private draft cache when no detached cache exists, but does not publish it until disposal. Two scopes created before either is disposed therefore hold different caches; disposing the second replaces the first cache under the same key. Concurrent edits to the same path also need an explicit preservation strategy. Fix and add concurrency and partial-restoration regressions before integration. Purge matching by entire Place also needs review against mutable metadata.

## Fixed

Draft cache identity now uses folder and workspace IDs and paths rather than the entire Place, preserving edits across folder settings and other display metadata changes while retaining account, machine and project isolation. A focused regression changes folder settings. Closest existing test checks reconnection and machine isolation, not metadata changes.

## Checks

- Desktop five focused workspace/files/terminal suites: 87 passed, exit 0 (before a formatting-only test adjustment)
- File-manager text-document suite: 20 passed, exit 0
- Desktop and file-manager typechecks: exit 0; desktop initially found an invalid test fixture field, corrected before the passing run
- Biome scoped files: exit 0; git diff --check: exit 0 before final test formatting

No full suite, live host, restart, commit or PR. In-flight hydration/save and other requested review dimensions remain incompletely reviewed; do not treat this as an approval.

## Follow-up, 2026-12-11

Place-filtered purge now compares canonical folder/workspace IDs and paths, so mutable settings do not prevent retiring a matching scope. The workspaceTarget suite passed (5 tests, exit 0) under the shared test lock. The overlapping-scope defect remains unresolved; no claim of safe concurrent draft preservation is made. Save tracing: disposal snapshots the dirty buffer before disposing its manager; a write already in flight may complete afterward, so restored pre-write state can conflict against the new disk version. Hydration checks disposal after each awaited open and preserves unhydrated cached drafts, but overlapping cache ownership still undermines this guarantee. No additional typecheck or lint was run for this follow-up.

## Parent resolution

The confirmed overlap defect is fixed. A renderer now serializes activated scopes for the same canonical place: the replacement retires the older scope synchronously before taking its detached dirty drafts. Provider construction is deferred until layout-effect activation, so discarded render attempts cannot replace the active editor. Late cleanup is idempotent. Purge retires matching scopes and deletes the detached cache. Restoring drafts tracks successful paths individually; a path temporarily occupied by a directory retains its draft, and the remote file view waits for hydration before accepting editor input. Regression tests cover overlapping replacements with edits to the same and different paths, late disposal, purge and temporary directory collision. Drafts remain memory-only and no automatic save is introduced.

Final parent combined desktop gate: 210 tests passed across workspaceTarget, FilesTab, FilesStore, TerminalTab, TerminalsStore, SidePanel, useRoutedWorkspace, SharedChat and shellCommands. File-manager text-document: 20 passed. Both typechecks passed after concurrent Changes work corrected its transient error. Isolated Electron acceptance remains outstanding.
