# Routed managed server commands

Implemented 2026-12-11 in the shared worktree without commit/PR, backend/protocol edits, app restart, live host or Electron checks.

## Integration

The existing Terminal tab's Commands button is enabled on routed workspaces. TerminalCommandsContent selects the workspace context before local project hooks; routed content uses RoutedServerCommands, shared ServerGridItem/GridList and the existing ServersStore polling/pending/refresh behavior. Native commands keep the existing local component and actions. No new server tab or parallel server store was added.

Transport.chatServers provides only finite list/start/stop methods. GET `/v1/spaces/:space/chats/:chat/servers` and POST `/servers/start|stop` use the authorized session adapter. Mutation JSON contains only copied canonical expectedPlace and name. Native project/place arguments do not enter the route/body. Missing native binding, negotiated list capability or transport seam shows unavailable state, never falls back locally. Start and stop independently require their negotiated capabilities, both in controls and before dispatch. Results are checked against scope retirement. Writes are not retried.

Each mounted routed scope gets its own ServersStore and canonical project/folder/worktree key. The store reads only while observed and releases its timers/listeners when the surface closes. Output reloads that scope's terminals and selects the returned terminal ID only from sessionsOf the exact project/folder/worktree. A missing or differently placed terminal produces an error; it never creates or substitutes a local terminal. Start shows the managed command's existing output when returned.

All preview/open actions are disabled, with an authenticated managed-preview explanation. No remote localhost URL is navigated or opened externally. Links are omitted from the routed command list. Launch-file editing is not exposed as a native action. This implements the Terminal Commands surface; routed Info and Browser remain governed by their existing panel restrictions, pending authenticated preview integration.

## Checks and limits

- Focused locked run of RoutedServerCommands.test.tsx, TerminalCommands.test.tsx, TerminalTab.test.tsx and httpTransport.test.ts: exit 0, 73 tests across four files
- Biome on all eight changed desktop files: exit 0
- Desktop typecheck passed after the transport/component implementation and initial fixture test. Final typecheck exited 1 on concurrent RoutedTeamGitControls.tsx lines 70–72: Input props missing required type. No errors reported in this slice; other writer's file left untouched and finding posted to coordination board
- Rendered fixture tests verify start/stop, canonical adapter arguments, scoped output selection, missing output refusal, no window.open and no preview action
- Transport test verifies exact chat-addressed URLs and expectedPlace/name mutation bodies
- Updated TerminalTab test's previous remote Commands absence expectation to match the newly enabled entry point
- Broader initial run included unchanged serversStore.test.ts: one failure in “drops the answer of a read that was on its way when a start was asked...” (rows[0] undefined), with 14 tests passing. This slice does not edit that store/test; cause not established, not claimed baseline-passing

Self-reviewed the finite routes, capability and lifecycle guards. No extra independent review pass was started, per the request to minimize subscription use. Account/machine switch during an in-flight server action and actual remote terminal streaming were not exercised end to end. Backend admission behavior is outside this renderer evidence.
