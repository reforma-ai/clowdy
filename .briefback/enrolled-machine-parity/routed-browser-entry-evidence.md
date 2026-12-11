# Routed Browser entry

2026-12-11, uncommitted renderer slice. Reused the shared-server evidence (53 affected tests) rather than repeating that gate. Concurrent main/backend preview changes were preserved.

Enabled connected routed Browser in SidePanel using the existing BrowserTab. A successful protected preview open now records only the bridge-returned origin on the active ChatWorkspaceScope. BrowserTab subscribes to that registration and filters window-wide tab state: routed contexts see only tabs with that exact origin; native contexts exclude protected preview tabs. A new scope without a registered preview starts on the existing server card, even if main still has a previous scope's tab selected.

When no eligible page is selected, native browser bounds are cleared and subsequent bounds updates remain hidden. Frozen-page state is cleared before paint. Scope retirement removes its origin from the visible state. Main lifecycle was coordinated on the board; main currently stops its connection on workspace close/revoke. This slice does not close or delete main-owned tabs; renderer filtering prevents stale tabs being presented as active while main retains them.

Routed address submission accepts only the registered protected origin. A draft creates a new tab instead of navigating a previous window tab. Raw desktop localhost and arbitrary external URL submission are refused. Native address behavior remains unchanged. External-open control is disabled for routed pages; resource/navigation enforcement inside protected pages remains main's preview-origin policy.

Routed pages never populate ProjectUi.browserPage and receive no local annotation owner or draft-creation callback. The existing annotation hook is inactive for those pages. Backend chat identity is not converted to a native chat ID. The original native browser/chat attribution remains unchanged.

Checks:

- Desktop typecheck: exit 0, including final draft-navigation adjustment
- Scoped Biome on BrowserTab, workspaceBrowserState, SidePanel, workspaceTarget and useServers changes: exit 0; browser test formatted separately
- Locked affected run of BrowserTab.test.tsx, BrowserAnnotations.test.tsx, SidePanel.test.tsx and workspaceTarget.test.tsx: exit 0, 98 tests in four files
- New rendered test verifies only the registered preview appears, desktop localhost is excluded, local browser-page attribution stays null, and changing to an unregistered scope restores the server card and hides native bounds

No Electron, full suite, live host, restart, commit or PR. The final draft-navigation adjustment was typechecked; the 98-test run preceded that one-line change. Main tab cleanup acknowledgement remains outstanding; the renderer does not claim actual native tab destruction. Real revoke/navigation across Electron native views remains unverified.
