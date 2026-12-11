# Selected-workspace native Transport consolidation

2026-12-11, uncommitted renderer slice after clean-switch backend f48b8f589. Concurrent backend consolidation was preserved. No new routed component was added.

## Delivered

Added daemon/selectedWorkspaceTransport.ts: one cached native-shaped Transport facade per ChatWorkspaceScope. It centrally validates canonical project/folder/workspace selection, negotiated capabilities and retirement before dispatch and after asynchronous results. Supported Git reads, viewed writes, selected commit/discard, branch create/delete and managed server methods adapt the existing authorized session operations. Unsupported methods throw, including personal GitHub/GitLab introspection, PR/network operations, generic commands, stash and unimplemented workspace lifecycle. There is no window/root transport fallback. One mutation latch is shared across methods, writes are not retried, and loss of authority or gateway responses produce an uncertain-outcome error.

RoutedChangesView now constructs its existing GitFacts/PlaceChanges with the facade instead of its duplicate read/viewed dispatch wrappers. routedGitWrites is reduced to capability presentation over the same facade, so commit/discard share central admission with branch operations. RoutedBranchPicker uses the native BranchSwitch with this facade, retaining shared BranchPickerView/NewBranchForm/local deletion confirmation and scoped refresh. Actor-aware team Git controls remain separate.

Connected existing negotiated `chat-git-switch-local` via the HTTP session adapter. Native switchGitBranch rejects combined creation/dirty policy, reads fresh status, refuses dirty/merge/rebase state, verifies the branch is local, resolves its exact tip through the existing negotiated local-delete-preview operation, and submits expectedPlace/expectedHead/targetCommit to the committed switch-local route. This additionally requires status, branches and delete-preview capabilities; missing prerequisites fail closed. Local-only deletion remains independent of switch enablement; remote deletion and dirty/stash switching remain unavailable. Existing create-only mode now independently enables branch-row switching when the clean-local capability and preview prerequisite are advertised.

## Remaining consolidation

The facade currently registers Git/server operations only; Files/Docs and Terminal still use their established per-scope stores/session transport and are not migrated here. The facade deliberately refuses unregistered methods rather than forwarding arbitrary native calls.

Native UI global dependencies still preventing full reuse:

- changes/useGitFacts.ts uses gitFactsOf(root.transport)
- changes/ChangesView.tsx builds PlaceChanges with root.transport
- changes/CommitBox.tsx reads root.transport, useAgents and useProjectUi for generation/conflict handling, native path menus and remote actions
- changes/useBranchSwitch.ts reads root.transport and calls native refreshFolderGit
- changes/useRemoteActions.ts reads root.transport; identity policy must remain distinct from selected-place filesystem/Git dispatch
- servers/useServers.ts reads serversOf(root.transport) and builds root-backed action contexts
- files/useFilesStore.ts and terminal/useTerminalsStore.ts still select scope stores versus root stores, rather than consuming a single transport context

Existing routed wrappers remain pending that context migration; this slice reduces their dispatch logic without rewriting unrelated UI. The earlier routedBranchModel preparation helper is no longer used by the mounted branch picker.

## Verification

One focused check: `bun run --cwd apps/desktop typecheck`, exit 0. Changed source was formatted; the heterogeneous central method dispatcher has an explicit local Biome noExplicitAny suppression. No additional lint gate, tests, review pass, Electron, full suite, live host, restart, commit or PR. Clean-switch UI and facade behavioral transitions remain untested in this slice; no behavior-pass claim is made beyond type correctness.

Parent integration moved routed server commands to the same facade, removed the unused branch adapter, and retained independent server action state rather than sharing the Git mutation latch. The focused combined check initially found five expectation failures in the viewed capability fixtures and retired-scope message. Fixed the required-read capability check, the viewed factory gate and the retired-scope message. The two affected Changes suites then passed five tests; the server component suite passed two tests after its latch separation. The commit-box component suite passed in the initial run and was not repeated. No Electron or broad suite was run.
