# Shared selected-workspace Git hooks

Implemented after 69e41ca30/da1bbec58 on 2026-12-11, uncommitted. Concurrent daemon work was preserved.

## Consolidation

Added useWorkspaceTransport as the single selection hook: a selected scope resolves to its cached native-shaped facade, undefined workspace context resolves to root.transport, and explicit null context resolves to a rejecting transport. Routed views can pass their existing explicit scope while their composition transitions to context-only use. The optional root-store hook permits standalone selected-workspace views without requiring a local project/root provider. A missing root with no workspace still throws.

Native useGitFactsStore/useGitFacts now use this selection hook. Routed Changes uses those same observation hooks and gitFactsOf cache, replacing its private GitFacts allocation and custom observe effect. It also uses placeChangesOf instead of a private PlaceChanges allocation, so scope/filter/diff state survives panel remounts within the same scope. Each retired/replaced scope still has a distinct facade identity and therefore distinct caches.

Native ChangesView now selects its model transport with the same hook. useBranchSwitch and useBranchStashes select the same transport; the shared branchSwitchOf cache retains one model for each PlaceFacts. Native folder-chip refresh stays native-only; selected scopes refresh their own GitFacts without invoking root folder refresh.

Removed RoutedBranchPicker.tsx. Existing BranchPicker now consumes the shared hook/cache, retains the existing BranchPickerView and native confirmation, and configures only supported action presentation for a scoped workspace. Local-only deletion context, confirmation retirement checks and scoped refresh are preserved. Actor-aware network identity and device-specific actions remain separate. No capability, route or permission was broadened.

The previously prepared routedBranchModel file was already absent at the starting revision; no remaining source references exist. routedGitWrites remains a used compatibility layer for the still-separate commit form, not dead code.

## Checks

- `bun run --cwd apps/desktop typecheck`: exit 0
- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/renderer/features/changes/useGitFacts.test.tsx src/renderer/features/changes/BranchPicker.test.tsx src/renderer/features/changes/RoutedChangesView.test.tsx src/renderer/features/changes/ChangesTab.test.tsx`: exit 0, 129 tests in four files
- Scoped Biome check/write on changed TypeScript files: exit 0

No redundant review, Electron, full suite, live host, restart, commit or PR. Tests cover existing observation and branch UI behavior plus standalone selected-scope rendering; no end-to-end scope-switch/remote host claim.

## Remaining root assumptions

CommitBox still reads root transport, agent inventory and project UI for generation, conflict actions and native path menus. useRemoteActions and useChatGitHubIdentity still depend on global transport/identity inventory; their actor/device policy must be separated before replacing those dependencies. Native sidebar/worktree composition still carries device-only actions. Files/Docs and Terminal continue selecting their established per-scope stores, and server UI still has its existing scope composition. RoutedChangesView and RoutedCommitBox remain until those action dependencies can be removed safely; this slice shares their facts, observation, model caches and branch UI without a broader rewrite.
