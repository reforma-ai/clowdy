# Cloud/Backend vs Daemon Boundary in Web (`apps/web`)

## Summary

In `apps/web`, `createWebRoot` (`packages/app/src/root.ts`) runs `RootStore` in `cloudOnly: true` mode with an unavailable local transport. Spaces, organizations, tasks, and the machine directory come from the Cloud Backend HTTP APIs (`/v1/*`). **All chats, runs, message streams, worktrees, Git status, files, terminals, and live activity come from the enrolled machine daemon**, proxied through the Cloud Backend's `BackendDaemonTunnel` (`/v1/machines/:machineId/daemon/v1/*`) and `TunnelSocketBridge`. The Cloud Backend database holds only lightweight `machine_chats` metadata (IDs, `spaceId`, `machineId`, `ownerUserId`, `runStatus`, timestamps) with no titles, prompts, transcripts, or worktrees. When a machine daemon is offline, the tunnel returns `409` (`The machine is offline`), peer activity is dropped, and the Web UI shows `<Unreachable>` (or `<FirstDevice>` if no machines exist).

---

## How it works

### Bootstrapping and transport in `apps/web`

1. `WebWorkspace` (`apps/web/src/WebWorkspace.tsx`) initializes `createWebBackendsBridge` (`packages/app/src/features/backends/webBackends.ts`) against `window.location.origin` using the browser session's short-lived `apiToken` (refreshed via `/auth/session`).
2. `WebWorkspace` calls `createWebRoot` (`packages/app/src/root.ts`), which constructs `RootStore` with:
   - `transport = createUnavailableTransport('No local daemon is running in the browser', false)`
   - `cloudOnly: true`
   - `ensureWorkspace: backendsBridge.ensureWorkspace` (`POST /v1/machines/:machineId/spaces/:spaceId/ensure`)
   - `createEnrolledTransport`: an `HttpTransport` pointing at `/v1/machines/:machineId/daemon` with `backendTunnel: true`.
3. `RootStore.load()` (`packages/app/src/stores/RootStore.ts`) skips local daemon calls, seeds `ActivityStore` with an empty synthetic snapshot (`{ chatCompletions: true, chats: [], runs: [] }`), loads shared Spaces/organizations via `readSharedSpaces` (`packages/app/src/features/backends/sharedSpaceDirectory.ts`), and opens enrolled daemon sessions (`openEnrolledDaemon`) for online/remembered machines.

### Data sources: Cloud Backend vs Enrolled Machine Daemon

| Domain | Source in `apps/web` | Transport / Endpoint |
| --- | --- | --- |
| Auth, Organizations, Invitations, Spaces | Cloud Backend (`apps/daemon/src/backend/server.ts`) | `/auth/*`, `/v1/spaces`, `/v1/organizations`, `/v1/invitations/mine` |
| Machine directory & workspace grants | Cloud Backend (`BackendMachines`) | `/v1/machines`, `POST /v1/machines/:id/spaces/:spaceId/ensure` |
| Shared Tasks, Labels, Comments, Claims | Cloud Backend (`BackendTasks` via `BackendTaskSource`) | `/v1/spaces/:spaceId/tasks/*`, `/v1/interactive` |
| Chats, Runs, Message Streams, Agents, Models | Enrolled Machine Daemon via Tunnel | `/v1/machines/:machineId/daemon/v1/*` (`GET /v1/snapshot`, `/v1/projects/:id/snapshot`, `/v1/events` SSE, `POST /v1/commands`, `/v1/interactive` WS) |
| Worktrees, Git, Files, Terminals, Servers | Enrolled Machine Daemon via Tunnel | `/v1/machines/:machineId/daemon/v1/projects/:id/*`, `/v1/terminals*`, `/v1/servers*` |
| `ActivityStore` (unread completions, working state) | Enrolled Machine Daemon via Tunnel (`applyPeerSnapshot` / `applyPeerEvent`) | Fed by each `EnrolledDaemonSession`'s `/v1/snapshot` and `/v1/events` |

### Cloud Backend Tunnel (`BackendDaemonTunnel` and `TunnelSocketBridge`)

- Web **never** connects directly to a machine daemon's local HTTP port.
- Every enrolled daemon connects outbound to the Cloud Backend (`apps/daemon/src/backend/server.ts`).
- `BackendDaemonTunnel` (`apps/daemon/src/backend/workspace/tunnel.ts`) multiplexes HTTP and SSE requests from `/v1/machines/:machineId/daemon/v1/*` over the machine's workspace WebSocket, validating:
  - Route allowlist and body schema (`classifyBackendWorkspaceRoute`, `parseBackendWorkspaceBody` in `packages/protocol/src/backendWorkspace.ts`).
  - Workspace authorization (`authorizeWorkspace`) and owner-only restrictions (`route.ownerOnly`, `isOwnerOnlyWorkspaceMutation`).
  - Per-actor revocation epochs (`validateContext`).
- `TunnelSocketBridge` (`apps/daemon/src/backend/workspace/socket.ts`) bridges WebSockets (`/v1/machines/:machineId/daemon/v1/interactive`, `terminals/:id/stream`, `projects/:id/fs/watch-socket`) over tunnel byte streams.

### What the Cloud Backend DB stores (`machine_chats`)

- `WorkerChatActivity` (`apps/daemon/src/backend/worker/chatActivity.ts`) listens to the local daemon's event store for linked projects and sends `chat-activity` messages over `/v1/worker/connect`.
- `BackendTasks.upsertMachineChats` (`apps/daemon/src/backend/tasks.ts`) writes into `machine_chats` and `machine_chat_tasks` (`apps/daemon/src/backend/taskSchema.ts`).
- `machine_chats` stores only `id`, `spaceId`, `machineId`, `projectId`, `ownerUserId`, `runStatus`, `createdAt`, and `updatedAt`. As noted in `tasks.ts`, it contains **no chat titles, prompts, transcripts, or worktrees**, and is used only for task claim binding, shared-task attribution, and remote chat opening. Web does not read its sidebar chat list or activity from `machine_chats`.

### Behavior when the machine daemon is offline

- **Backend**: `BackendDaemonTunnel.request` and `ensureSpace` check `this.peers.get(machineId)?.data.ready`; if absent, they throw `BackendError('conflict', 'The machine is offline')` (HTTP `409`).
- **Store**: `RootStore.openEnrolledDaemon` marks `peer.phase = 'unreachable'` with `'This machine is offline'` (or `'Workspace access was revoked'`). When a peer disconnects or is dropped, `ActivityStore.dropPeer(daemonId)` removes its chats and runs; if no other peer is connected, `ActivityStore.status` becomes `'unavailable'`.
- **UI (`packages/app/src/features/agents/Screen.tsx`)**:
  - If `spaceProject.backendOnly` has no `machineChoices`, no `unavailableBinding`, and no open `chat`/`run`, Web renders `<FirstDevice>`.
  - If an `unavailableBinding` is selected (offline, revoked, or connecting), `Screen.tsx` renders `<Unreachable>` with a Retry button calling `root.retryEnrolledDaemon(unavailableBinding.daemonId, spaceProject.id)`.
  - Without a connected `binding.state`, `AgentList.tsx` has no chats or worktrees to list for that offline machine.

---

## Relevant files and modules

- `apps/web/src/WebWorkspace.tsx` — mounts `WebBackendsBridge` and `createWebRoot`.
- `apps/web/src/App.tsx` — browser auth session, `apiToken` refresh, and `WebWorkspace` host.
- `packages/app/src/root.ts` — `createWebRoot` (`cloudOnly: true`, `HttpTransport` with `backendTunnel: true`).
- `packages/app/src/features/backends/webBackends.ts` — `createWebBackendsBridge` (browser `/v1/*` and `ensureWorkspace`).
- `packages/app/src/stores/RootStore.ts` — `cloudOnly` mode, `openEnrolledDaemon`, `ensureEnrolledSpace`, `retryEnrolledDaemon`, `activePlaceBinding`.
- `packages/app/src/stores/ActivityStore.ts` — `applyPeerSnapshot`, `applyPeerEvent`, `dropPeer`, `status`.
- `packages/app/src/features/agents/Screen.tsx` — `backendOnly` loading, `<FirstDevice>`, and `<Unreachable>` offline handling.
- `apps/daemon/src/backend/server.ts` — `/v1/*` backend routes, `/v1/worker/connect` (`WorkerHub`), `/v1/machines/:id/daemon/v1/*` dispatch.
- `apps/daemon/src/backend/workspace/tunnel.ts` — `BackendDaemonTunnel`.
- `apps/daemon/src/backend/workspace/socket.ts` — `TunnelSocketBridge`.
- `apps/daemon/src/backend/worker/chatActivity.ts` — `WorkerChatActivity`.
- `apps/daemon/src/backend/tasks.ts` & `taskSchema.ts` — `upsertMachineChats` and `machine_chats` table.
- `packages/protocol/src/backendWorkspace.ts` — `classifyBackendWorkspaceRoute`, `parseBackendWorkspaceBody`.

---

## Constraints

- **Offline unavailability of daemon-hosted state**: Any state stored only on the machine daemon (like chats/worktrees today) is unreachable in Web when the machine daemon is offline (`409` from `BackendDaemonTunnel`). State stored on the Cloud Backend remains available offline and loads without waiting on machine tunnels.
- **Privacy and data-residency boundary**: The Cloud Backend DB intentionally excludes chat titles, prompts, and transcripts (`machine_chats` is metadata-only). Storing **drafts** (prompt text, file references, reply quotes) on the Cloud Backend changes this privacy boundary compared to storing them on the machine daemon or browser `localStorage`.
- **Tunnel allowlist**: `BackendDaemonTunnel` strictly enforces `classifyBackendWorkspaceRoute` and `parseBackendWorkspaceBody` (`packages/protocol/src/backendWorkspace.ts`). Any new daemon HTTP/command endpoints for syncing read state, drafts, or worktree order must be explicitly added to `BackendWorkspaceOperation` and its schema/authorization rules.
- **Multi-user shared machines**: A machine daemon can grant workspace access (`workspace.access === 'granted'`) to non-owner organization members. Per-user client state (read state, drafts, sidebar order) stored on the machine daemon must be scoped by `userId` (actor) so users do not overwrite or leak each other's state.

---

## Open questions

1. **Where should each state category live across the boundary?**
   - **Read state** (seen chat completions): Cloud Backend (available offline, cross-device even when a machine is asleep, single fetch) vs Machine Daemon (next to `chat.completion` itself, requires online machine).
   - **Drafts** (unsent message text, attachments, quotes): Cloud Backend (cross-device when machine is offline, but puts prompt text in Cloud DB) vs Machine Daemon (keeps prompt text off Cloud DB, but unavailable when machine is offline).
   - **Worktree/Chat order**: Machine Daemon (naturally scoped to that machine's `folderId`/`path`/`chatId`) vs Cloud Backend keyed by `(userId, machineId, spaceId)`.
2. **Offline editing in Web**: Should Web allow editing/viewing drafts or marking completions read while the target machine daemon is offline, or is offline read-only/unavailable acceptable since chats themselves cannot be opened offline?
3. **Local-only projects without a Cloud Backend**: On Desktop, projects not linked to any Cloud Backend (`!this.#backends?.linkOf(projectId)`) have no Cloud Backend at all—meaning any Cloud-only sync path would not cover local-only Desktop usage (e.g. multiple Desktop windows/clients) unless the machine daemon also participates.

---

## Assumptions and limits

- Findings are based on static code inspection of `apps/web`, `packages/app`, `apps/daemon/src/backend`, and `packages/protocol/src/backendWorkspace.ts`. No runtime tests or edits were executed.
