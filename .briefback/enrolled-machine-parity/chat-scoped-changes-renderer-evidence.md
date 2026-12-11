# Routed Changes renderer reads

Implemented on `b7e0fe12ebe6ea4ce3420743e997ab26251e7664`, 2026-12-11, with concurrent uncommitted Files/Docs/Terminal and backend changes preserved. No commit or PR created.

## Result

`Transport.chatGitReads` supplies only six typed reads. HttpTransport maps them to GET `/v1/spaces/:space/chats/:chat/git/{head,status,changes,branches,file,viewed}` on the authorized session adapter. Local project/place parameters never enter these URLs. There is no generic proxy or write route.

ChangesTab selects the workspace context before consulting local project state. A routed workspace owns a separate GitFacts and PlaceChanges model, transport wrapper, diff cache and viewed cache. Replacing the scope replaces these models even when native IDs coincide. Requests check availability before dispatch and after response; retired scope results cannot populate the new scope's models.

The routed view reuses ChangesToolbar, ChangesList, DiffCard, GitFacts and PlaceChanges. It shows the machine identifier and canonical worktree path. Viewed controls are disabled, and the model refuses viewed changes. Commit/discard, branch switching, comparison-base writes, network Git, PR and account controls are absent. Personal identity hooks, path menus and local chat quoting are not mounted. Unsupported reads fail without a local transport fallback. Native local Changes retains its existing view and behavior.

## Integration patch

Shared SidePanel, useRoutedWorkspace, workspaceTarget and file/terminal stores were not edited. Parent must apply `chat-scoped-changes-sidepanel.patch` beside this file: it adds `changes` to SidePanel's connected routed-tab allowlist. Until applied, the existing unavailable panel still blocks entry. The patch is intentionally separate from concurrent composition edits.

The rail summary remains unavailable for routed targets under the existing guard; this slice does not add local summary or identity reads.

## Checks

- Desktop `bun run --cwd apps/desktop typecheck`: exit 0
- Biome check on all eight owned TypeScript files: exit 0
- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/renderer/daemon/httpTransport.test.ts src/renderer/features/changes/ChangesTab.test.tsx src/renderer/features/changes/RoutedChangesView.test.tsx src/renderer/features/changes/PlaceChanges.test.ts src/renderer/features/changes/DiffCardAddToChat.test.tsx`: exit 0, 157 tests in five files
- Added transport coverage to the existing HttpTransport suite for all six exact chat URLs, bounded query encoding, absence of local IDs and finite method exposure
- Added a separate routed-view test because existing ChangesTab tests mount local project providers: rendering routed Changes without any local project/account provider succeeds
- Independent source review found the missing SidePanel enablement and an unconditional local diff quoting hook. Supplied the separate integration patch and split the hook into the local-only body; also removed the local close-panel hook from the routed view

The first focused run exposed a new local observation regression after splitting ChangesTab; wrapping LocalChangesTab in observer fixed it and the final 71 ChangesTab tests pass. The initial transport test used the wrong fetch injection option; corrected before the passing final run.

No full suite, live host, app restart, Electron interaction or integrated SidePanel patch check was run. Remote A → B → local and revocation races are enforced by per-scope ownership/availability checks but lack a dedicated renderer transition test in this slice. Branch/head reads are exposed and covered at the transport seam; the read-only UI currently derives branch facts from status and offers no branch picker.

## Parent integration

Applied the separately supplied SidePanel enablement, and made a routed selection without an authorized workspace provider show unavailable instead of constructing the local Changes view. Updated the panel regression for enabled Changes and deliberately unavailable Tasks. Final rerun of ChangesTab and SidePanel: 115 tests passed; desktop typecheck and scoped lint passed. The broader five-suite 157-test result above preceded the final integration. Read-only behavior remains; no real Electron or Git write acceptance yet.
