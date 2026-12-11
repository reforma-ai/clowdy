# Routed selected Git writes

Implemented after `4703eec5f2f14b4b6f93c5989bc7c9473432f9e5`, 2026-12-11. No commit or PR. Concurrent backend/protocol changes were not edited.

## Result

Added a finite typed selected-write transport adapter for chat commit/discard. POST bodies pin canonical project/native chat/folder/workspace IDs through expectedPlace, use explicit null for root mode, and include only selected paths and commit message. Conclude is rejected before dispatch. Local project/place arguments never choose the target. No retry, generic command, network or credentials route is exposed.

Routed Changes reuses CommitDraft for selection/message/commit state, the existing CommitFileRow checklist, and openDiscardDialog for path-based destructive confirmation. The routed form shows machine/worktree context and machine Git author/signing/hooks behavior. It does not mount the native CommitBox hooks. Each action requires its own advertised operation. Viewed capability behavior remains intact; readonlyTarget stays true, so local quoting/path actions and all branch/stash/network/PR actions remain unavailable.

Confirmation callbacks recheck workspace availability, file revision, merge/rebase and stale facts. A shared adapter latch prevents overlapping writes; discard also occupies the draft's writing state so commit is disabled. Guards reject retired scopes before dispatch and reject responses after retirement. Disconnect and gateway failures report an uncertain outcome and instruct refresh before an explicit next action. Draft errors and discard modal errors retain failures. Success/failure requests a refresh of the selected scope's GitFacts, which updates status and lists/viewed marks. No mutation is automatically replayed.

## Checks

- Desktop typecheck: exit 0
- Scoped Biome: exit 0 on nine changed files; final latch edit formatted and checked separately
- Focused locked Vitest: exit 0, 117 tests in httpTransport, routedGitWrites, RoutedChangesView, CommitBox and DiscardChanges
- Final routedGitWrites rerun after latch cleanup fix: exit 0, one test
- Transport regression checks exact selected commit/discard bodies and no conclude dispatch
- Guard test checks canonical native binding, per-operation gating, retired-scope refusal and no replay after a lost result
- Independent source review identified uncertain gateway handling, concurrent discard admission and missing latch cleanup. All three were fixed; final cleanup was self-checked and typechecked

No full suite, live host, restart or Electron check. The rendered commit/discard interaction on a real enrolled machine, target switching during confirmation, and in-flight disconnect/reconnect remain unverified end to end. Errors belong to the issuing view/modal; this slice does not persist commit drafts or uncertain outcomes across a disposed workspace scope. Backend admission and server Git behavior are outside this renderer evidence.

## Checklist refinement before integration

Replaced the provisional routed form styling with shared PanelHeader, Text, Scrollable, GridList and existing CommitBox layout classes plus a scoped sidebar CSS module. Removed all inline styles and the separate discard button for every file. Right-click or ContextMenu/Shift+F10 on a file opens a shared Popover/Menu with only Discard changes; no native PathMenu actions are mounted. File row activation opens its uncommitted diff. Added select-all/count heading, explicit read-only capability notice, capped-list notice and Ctrl/Cmd+Enter commit from the message field. Menus close on model teardown or when the file disappears.

Added RoutedCommitBox.test.tsx because the native CommitBox tests require local root state and cannot verify a routed form with no local project provider. The rendered test uses FixtureTransport Git reads/writes, types a commit message and presses Commit, opens a file's actual contextual menu, verifies discard and refresh, and verifies that retiring the scope after opening confirmation refuses dispatch. It captures the existing discard dialog callback rather than rendering the modal, whose behavior remains covered by DiscardChanges.test.tsx.

Exact refinement checks:

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/renderer/features/changes/RoutedCommitBox.test.tsx src/renderer/features/changes/RoutedChangesView.test.tsx src/renderer/features/changes/CommitBox.test.tsx src/renderer/features/changes/DiscardChanges.test.tsx src/renderer/features/changes/routedGitWrites.test.ts`: exit 0, 75 tests in five files
- Desktop typecheck after final interaction refinements: exit 0
- Biome on RoutedCommitBox.tsx, RoutedCommitBox.test.tsx and RoutedCommitBox.module.css: exit 0
- Independent source review confirmed component/layout reuse and retained safety boundaries; requested menu cleanup and keyboard parity were added afterward

The initial rendered test used React's tracked textarea setter and did not dispatch the change; corrected to the native setter used by existing tests before the passing run. No backend/protocol files were edited. No app restart, live host, full suite, commit or PR. Visual appearance in Electron remains unverified.

Final post-refinement rerun of RoutedCommitBox.test.tsx and RoutedChangesView.test.tsx under the test lock: exit 0, six tests in two files.
