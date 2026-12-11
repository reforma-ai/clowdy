# Stage 5 evidence

Task: CLO-687, parent CLO-682. Candidate: `bccce46fc` plus the paths below, macOS, Bun 1.4.4. Parent integrates; no commit, plan edit, running app restart or full monorepo suite.

## Behavior and audit

Backend enrollment is primary. Legacy Direct API-key connections and incoming-access settings are retired. SSH installation and SSH daemon tunnels remain supported; these are distinct from Direct. Local backend network access remains explicit opt-in; prefer private VPN or optional SSH tunnels, with no public exposure required.

Removed Direct onboarding mode/token fields, incoming-access UI/IPC/preload bridge, Direct client/proxy, daemon secondary listener, digest-only Direct authentication, management routes and server Direct/token commands. Removed their obsolete tests; retained focused retirement coverage. Protocol no longer advertises Direct addresses or management response types.

Saved Direct records and credentials are neither deleted nor converted to SSH. Main rejects creation, editing and removal of retired records; launch/connect fails closed, preserves active selection and returns no daemon source, so a retired selection cannot expose local Spaces as remote ones. The connection list hides retired entries; an active retired window explains retirement and requires an explicit choice of this computer. Legacy metadata parsing stays solely for round trips. Legacy environment settings and database settings remain inert and untouched; no migration or deletion runs.

Preserved base daemon bearer authentication, loopback HTTP/SSE/WebSocket transport, SSH discovery/install/update/host-key trust, backend enrollment/network settings, and all Space/chat/file data. `main/remote/directSecrets.ts` and tests remain: despite the name, backend credential storage imports this encrypted storage helper. Deleting it would break active backend credentials. No relay, filesystem scope expansion or new execution route was added.

Reference audit covered desktop UI/main/preload/shared IPC and dynamic channels, daemon config/HTTP/server CLI, protocol and docs/tests. Product Direct references remaining are retirement handling or compatibility metadata; unrelated Git direct-IP wording and historical Briefback evidence remain. The earlier desktop-connection-onboarding document is explicitly superseded. Stage 4's description of Direct as SSH was imprecise: SSH and the API-key listener are distinct implementations.

## Reusable SSH infrastructure for CLO-688

Keep `apps/desktop/src/main/remote/ssh.ts` (OpenSSH runner, argument arrays, target/config/discovery/tunnel arguments, identity file and SSH config/ProxyJump support), `trust.ts` (app-owned known_hosts and explicit fingerprint confirmation), `probe.ts` (held loopback ports), `connection.ts` (tunnel process, health, reconnect/backoff/disposal), `service.ts` (serialized lifecycle/trust coordination), `install.ts`, `installProbe.ts`, `updateProbe.ts`, `packages.ts` and `source.ts`. Existing SSH dialogs and shared target validation also remain. Credentials for SSH are the user's OpenSSH keys/config; daemon token discovery stays inside the SSH path. Backend credential encryption remains in `main/backends/secrets.ts` and shared `remote/directSecrets.ts`.

CLO-688 may reuse these primitives for a backend-specific SSH tunnel, but the current `RemoteConnection` discovers a daemon and switches the whole window. It is not already a backend tunnel contract. Keep backend identity/membership separate, preserve host-key verification and explicit consent, and do not use legacy Direct metadata to infer SSH targets. This stage does not implement CLO-688.

## Changed paths

Evidence itself: `.briefback/unified-machine-connections/stage5-evidence.md`

- `.briefback/distributed-backend/desktop-connection-onboarding.md`
- `apps/daemon/server/README.md`
- `apps/daemon/server/clowdy-server.sh`
- `apps/daemon/server/clowdy-server.test.ts`
- `apps/daemon/src/config.ts`
- `apps/daemon/src/daemon.ts`
- `apps/daemon/src/db/directAccess.ts`
- `apps/daemon/src/http/fs-watch-socket.ts`
- `apps/daemon/src/http/guard.ts`
- `apps/daemon/src/http/server.ts`
- `apps/daemon/src/http/terminals.ts`
- `apps/daemon/test/direct-client.test.ts`
- `apps/daemon/test/direct.test.ts`
- `apps/desktop/AGENTS.md`
- `apps/desktop/src/main/daemonProbe.test.ts`
- `apps/desktop/src/main/daemonProbe.ts`
- `apps/desktop/src/main/directInterfaces.ts`
- `apps/desktop/src/main/index.ts`
- `apps/desktop/src/main/ipc.test.ts`
- `apps/desktop/src/main/ipc.ts`
- `apps/desktop/src/main/remote/directConnection.test.ts`
- `apps/desktop/src/main/remote/directConnection.ts`
- `apps/desktop/src/main/remote/directProxy.test.ts`
- `apps/desktop/src/main/remote/directProxy.ts`
- `apps/desktop/src/main/remote/index.ts`
- `apps/desktop/src/main/remote/service.test.ts`
- `apps/desktop/src/main/remote/service.ts`
- `apps/desktop/src/preload/index.ts`
- `apps/desktop/src/renderer/features/backends/LocalConnectionDetails.test.tsx`
- `apps/desktop/src/renderer/features/backends/LocalConnectionDetails.tsx`
- `apps/desktop/src/renderer/features/backends/MachineRow.tsx`
- `apps/desktop/src/renderer/features/backends/MachinesPage.test.tsx`
- `apps/desktop/src/renderer/features/remote/EnvironmentDialog.test.tsx`
- `apps/desktop/src/renderer/features/remote/EnvironmentDialog.tsx`
- `apps/desktop/src/renderer/features/remote/EnvironmentsPage.test.tsx`
- `apps/desktop/src/renderer/features/remote/RemoteChrome.test.tsx`
- `apps/desktop/src/renderer/features/remote/remoteStore.ts`
- `apps/desktop/src/renderer/features/remote/remoteView.ts`
- `apps/desktop/src/shared/bridge.ts`
- `apps/desktop/src/shared/remote.ts`
- `packages/protocol/src/api.ts`

## Verification

- Desktop renderer remote suite: 9 files, 165 tests passed, exit 0, including SSH form behavior, hidden retired entries, retained active retirement state, and refusal to edit retired metadata as SSH.
- Desktop main remote suite reported by implementer: 329 tests passed; final service fixture rerun 49 passed, exit 0. Separate reviewer reran main and renderer remote: 24 files, 494 tests passed, exit 0, including explicit source `none` and active-id preservation.
- Desktop incoming IPC/probe: 58 tests passed, exit 0. Independent reviewer also ran renderer remote + IPC/probe: 223 tests passed, exit 0.
- Desktop typecheck (`bun run typecheck`, includes scripts): exit 0.
- Independent daemon reviewer: retirement + backend-network, 15 tests passed, exit 0; verifies network remains opt-in. Initial fixture used a nonexistent projects route; author corrected it to snapshot and reran. No production defect found.
- Final combined desktop: `bun run test src/main/remote src/main/ipc.test.ts src/main/daemonProbe.test.ts src/renderer/features/remote src/renderer/features/backends/MachinesPage.test.tsx` — 27 files, 569 passed, exit 0. A stale MachinesPage test expected the deleted listener controls; removed it, then reran successfully.
- Daemon author final: `bun test test/direct.test.ts test/http.test.ts server/clowdy-server.test.ts test/terminal-stream.test.ts test/fs-watch-socket.test.ts --timeout 20000` — 73 passed, one existing skip, exit 0. `test/terminal-stream.test.ts` does not exist, so actual terminal coverage came from the subsequent `test/terminals.test.ts` plus `test/backend-network.test.ts` run: 60 passed, exit 0.
- Daemon and protocol `bun run typecheck`, scoped daemon Biome and `sh -n server/clowdy-server.sh`: exit 0 (author). Final desktop typecheck repeated after review: exit 0.
- Final scoped Biome over all 28 changed surviving TypeScript files: exit 0. `git diff --check`: exit 0. All final checks use the candidate and changed paths listed here.

New regression coverage extends the existing service suite for retirement/no fallback and replaces Direct daemon lifecycle fixtures with record-preservation and retired-command/route checks; no duplicate fixture suite was added. Obsolete MachinesPage listener expectations were removed with their deleted UI.

## Independent review

Two separate reviewers covered each other's authored areas. Main service/renderer reviewer found no runtime defect and strengthened no-local-fallback assertions. Daemon/renderer/IPC reviewer found the incorrect fixture route, corrected by its author, and confirmed retired listeners/routes disappear while local authentication and backend network opt-in stay intact. No production issue remains reported.

## Remaining gaps

No live Electron/visual acceptance, physical SSH host, two installed desktops, packaged launch, Windows or real provider execution was checked. No existing user data or running app was touched. Focused suites do not establish full integrated parity. Preserve Stage 4 gaps: shared edit/fork/steer/attachments/task UI, remote files/terminal/Changes/browser/provider management, desktop team GitHub operations, personal Git choice, and polling behavior. SSH backend UI is CLO-688, not delivered here. Stage 6 integrated acceptance remains with the parent.
