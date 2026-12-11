# Shared Changes layout

Implemented after shared CommitBox 92f921129 on 2026-12-11, uncommitted. Concurrent daemon dispatch consolidation was left untouched.

Removed RoutedChangesView.tsx. ChangesTab now mounts existing ChangesView for a selected workspace using its canonical project/place. ChangesView selects the established workspace transport and shared facts/model caches; its one ChangesLayout supplies the resizable diff/sidebar panels, toolbar/filter, fold behavior, lazy diff list, sidebar toggle and stored dimensions for both contexts. No second diff layout or routed model is constructed. Removed the obsolete fixed commit-sidebar CSS wrapper.

NativeChangesView retains native identity hooks, while selected workspaces bypass them. ChangesSidebar is the action boundary: its native content retains repository/account lookup, local setup, stash, network and PR behavior; selected scope actions use the existing BranchPicker, actor-aware team controls and shared CommitBox only. Selected sidebar actions carry canonical machine/worktree context and refresh the selected scope. Native close-panel controls requiring local project UI are not mounted for selected scopes. No local root/provider fallback is added, and a null workspace or missing Git read capability fails closed. Existing facade and confirmation retirement guards are unchanged.

Moved standalone selected-view coverage to ChangesView.workspace.test.tsx. It mounts the common resizable layout without any root/local project provider, verifies canonical read addressing/viewed capability gates and the shared Source control toggle. Existing local ChangesTab and identity suites cover the native branch of the action boundary.

Checks:

- Desktop `bun run --cwd apps/desktop typecheck`: exit 0 before final observer-only fixes
- Scoped Biome on all five changed UI/CSS/test files: exit 0; observer fixes formatted/checked afterward
- Final affected run: `clowdy with-lock tests -- bun run --cwd apps/desktop test src/renderer/features/changes/ChangesTab.test.tsx src/renderer/features/changes/ChangesView.workspace.test.tsx src/renderer/features/changes/CommitBox.workspace.test.tsx src/renderer/features/changes/GitHubIdentity.test.tsx`: exit 0, 113 tests in four files

The initial affected run exposed lost native MobX observation after moving hooks into child components: four create-repository cases and one identity-retry case failed. Explicit observer wrappers on the native sidebar/view restored them; all final cases pass. No extra review, Electron, live host, full suite, restart, commit or PR. Actual remote resizing/navigation remains unverified. Capability/identity-specific sidebar composition remains intentional; Files/Terminal and broader worktree/device-only UI are outside this slice.
