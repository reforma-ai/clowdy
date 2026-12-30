# Device transport

**Status:** verified 2026-12-30 @ fc03143dc, Organization sharing checked @ b11a3f1c4

Each device runs an execution daemon. The app addresses the selected device
through a transport, whether the connection is local, forwarded over SSH, or
relayed through a collaboration backend. Use the device or transport supplied
by the caller, then read its capabilities. The
[device branch test](../../../packages/app/src/daemon/deviceBranches.test.ts)
covers the small set of intentional local-only paths.

## Boundaries

- For enrolled devices,
  [workspace authorization](../../../apps/daemon/src/backend/machines/workspaceGrants.ts)
  checks machine access and client approval, and resolves the Organizations
  the caller can use. The [backend tunnel](../../../apps/daemon/src/backend/workspace/tunnel.ts)
  and [worker workspace handler](../../../apps/daemon/src/backend/worker/workspace.ts)
  carry workspace operations. Desktop binds the device route in
  [its main process](../../../apps/desktop/src/main/backends/workspaceConnection.ts).
- Devices remain attached to their account when shared with an Organization.
  [Resource access](../../../apps/daemon/src/backend/resourceAccess.ts) applies
  the Organization's policy. For a member using a shared device,
  [machine access](../../../apps/daemon/src/backend/machines/access.ts) limits
  workspace access to qualifying Organizations. The
  [tunnel authorization](../../../apps/daemon/src/backend/workspace/authorization.ts)
  rechecks access and detects revocation during a connection. Configure sharing
  in the [Organization's Devices section](../../../packages/app/src/features/settings/organization/OrganizationDevices.tsx).
- A shared chat listing and an authorized workspace connection have separate
  access checks. When adding a daemon command, classify it in
  [the backend workspace policy](../../../packages/protocol/src/backendWorkspace.ts)
  and include its minimum version when older devices need a capability check.
- The [app transport](../../../packages/app/src/daemon/httpTransport.ts)
  manages foreground and background interactive channels. Slow reads have
  their own admission limits, so an expensive worktree or Git read need not
  delay a cheap background read. Route classes live in
  [the app](../../../packages/app/src/daemon/interactiveRoutes.ts),
  with shared framing in [the protocol](../../../packages/protocol/src/interactive.ts)
  and server admission in [the execution daemon](../../../apps/daemon/src/http/interactive-session.ts).

See the [server guide](../../../apps/daemon/server/README.md#connections-and-optional-ssh-tunnels)
for enrollment and connection setup. The [runtime performance change](https://github.com/reforma-ai/clowdy/pull/117)
records the original benchmarks and their scope.
