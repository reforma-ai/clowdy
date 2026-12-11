# Shared commit checklist

Implemented after shared hooks 67ecb30d7, 2026-12-11, uncommitted. No new parity abstraction layer or routed UI was added.

## Consolidation

Removed RoutedCommitBox.tsx, its CSS module and routedGitWrites.ts. Existing CommitBox now selects the workspace transport and renders one common form, checklist and CommitDraft cache. A native-only child resolves the existing agent inventory, settings, sync/abort and local project hooks; selected scopes never mount that child. The existing shared form keeps native layout, keyboard commit, checkbox selection, contextual menu, truncation and merge display.

The checklist uses the same selected transport. Native scopes keep PathMenu and existing discardChanges behavior. Selected scopes expose only capability-gated contextual Discard through the shared Menu and native confirmation, with canonical machine/worktree context. Confirmation rechecks scope retirement, generation, switching, merge/rebase, stale status and file revision; discard occupies the draft writing state and uses the central mutation latch. It refreshes the actual selected place on completion/failure.

The selected form disables commit when unadvertised or concluding a merge, commits with explicit sync=false, and does not read the personal sync gate. Generation/settings, conflict agent actions, abort, sync menu and personal failure-dialog behavior remain native-only. Selected commit failures remain inline with no automatic retry; uncertain transport errors retain their central explanation. The machine Git author/signing/hooks note and read-only capability notice remain visible. Actor-aware Git identity controls are unchanged.

RoutedChangesView now mounts the common CommitBox inside a CSS layout wrapper. The routed rendered fixture tests moved to CommitBox.workspace.test.tsx and exercise the common component without local project state. The old compatibility-layer test moved to daemon/selectedWorkspaceTransport.test.ts and now checks the facade directly. No source references to the removed routed component/adapter remain.

## Verification

- Desktop `bun run --cwd apps/desktop typecheck`: exit 0 (before final confirmation-generation guard addition)
- Scoped Biome on changed source/CSS/tests: exit 0
- Final `clowdy with-lock tests -- bun run --cwd apps/desktop test src/renderer/features/changes/CommitBox.test.tsx src/renderer/features/changes/CommitBox.workspace.test.tsx src/renderer/features/changes/DiscardChanges.test.tsx src/renderer/features/changes/RoutedChangesView.test.tsx src/renderer/daemon/selectedWorkspaceTransport.test.ts`: exit 0, 75 tests in five files

The first affected run passed all UI suites but failed the moved facade test's old error-text expectation; corrected to match the facade's existing retired-scope error before the final passing run. No redundant review, Electron, full suite, live host, restart, commit or PR. Actual remote host behavior remains unverified. Native remote actions/actor identity and the broader Changes sidebar still require separate policy-aware composition; this slice consolidates only the commit feature.
