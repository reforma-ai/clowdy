# Transport contract and verification

## Actual connection paths

| Connection | Path to native daemon | Extra rules on the path |
| --- | --- | --- |
| This device | App `HttpTransport` to the native daemon | Native route and command validation, loopback credentials |
| SSH device in the workspace list | App `HttpTransport` to desktop `WorkspaceConnection`. With a registered, healthy direct SSH address, the proxy can use the forwarded native daemon; otherwise it uses the backend tunnel | The desktop proxy's route rules also apply in direct mode. Relay mode adds the backend and worker checks |
| Cloud device | App `HttpTransport` through desktop proxy and backend workspace relay to the daemon worker. Web uses the backend endpoint directly | Owner and approved client access, revalidation and revocation, route and body admission, worker readiness and stream limits |

`WorkspaceConnection` picks SSH direct access from machine identity and health, then forwards the same native URL. The relay worker also dispatches to the native handlers, and the authorized owner gets the native local-owner actor. Older plans describe a different shared-machine policy. In current code access requires an active machine owner, with Cloud remote access and approved client checks. Keep these checks and bound the scope to the chosen device. OS actions such as opening Finder or opening a remote server URL on the client require their own device-aware behavior.

Sources: [`registry.ts`](../../../packages/app/src/daemon/registry.ts#L65), [`backends/service.ts`](../../../apps/desktop/src/main/backends/service.ts#L430), [`workspaceConnection.ts`](../../../apps/desktop/src/main/backends/workspaceConnection.ts#L439), [`requestProxy.ts`](../../../apps/daemon/src/backend/workspace/requestProxy.ts#L76), [`worker/tunnel.ts`](../../../apps/daemon/src/backend/worker/tunnel.ts#L33), [`workspaceGrants.ts`](../../../apps/daemon/src/backend/machines/workspaceGrants.ts#L20).

Some limits are deliberate. For example, a native file write permits 64 MiB, whereas the workspace proxy applies the 8 MiB tunnel budget before choosing direct SSH or relay. Surface effective limits on the selected route or explicitly converge them. Interactive WebSocket messages also take different paths: direct SSH forwards them to the native session, while the relay worker classifies each interactive HTTP request. Exercise both paths so a request passing on SSH does not hide a relay mismatch. Sources: [`fs.ts`](../../../packages/protocol/src/fs.ts#L96), [`backendWorkspace.ts`](../../../packages/protocol/src/backendWorkspace.ts#L404), [`workspaceConnection.ts`](../../../apps/desktop/src/main/backends/workspaceConnection.ts#L553), [`worker/tunnel.ts`](../../../apps/daemon/src/backend/worker/tunnel.ts#L121).

## Finding 4: File links have a second request-shape mismatch

The native path resolver handles absolute paths and returns a relative path for files inside the selected checkout. A file chip passes the path as written by an agent. The remote classifier accepts only a relative workspace path for this operation. A classifier probe accepted `src/main.ts` and rejected `/workspace/app/src/main.ts`; the file chip deliberately does not search after a rooted path fails. This makes an absolute link inside the actual checkout fail on the remote route even when the same link resolves natively. Convert paths inside the known daemon checkout to workspace-relative references, with final containment enforced on the daemon. Preserve refusal and avoid fallback searches for paths outside it.

Sources: [`FileChip.tsx`](../../../packages/app/src/stream/markdown/FileChip.tsx#L54), [`fs/resolve-path.ts`](../../../apps/daemon/src/fs/resolve-path.ts#L10), [`backendWorkspace.ts`](../../../packages/protocol/src/backendWorkspace.ts#L578).

## Finding 5: Reachable does not imply compatible

The desktop proxy declares the connection ready after health succeeds. Its `requiredOperations` check and its resulting local operation set use the desktop build's constants. The web client also derives connected status from health. Backend and worker exchange operation names, and the backend checks support when a request arrives. This exchange does not distinguish two schemas for a single operation, as in the draft key change. In addition, the current `ready` handler rejects an offer containing an operation it does not recognize, before it takes the intersection, so some additive changes can prevent a mixed-version worker from becoming ready. The direct SSH service already checks the native protocol major, which is a useful baseline. No deployed peer versions were inspected.

Expose authenticated workspace compatibility as part of connection setup. Report the operation set the server can actually serve and distinguish incompatible versions from offline, revoked and temporarily unavailable. Version contract changes to existing operations, and test the supported upgrade order between renderer/shell, relay and daemon. Keep unfamiliar operations out of the admitted set and retain the current authorization and request validation.

Sources: [`workspaceConnection.ts`](../../../apps/desktop/src/main/backends/workspaceConnection.ts#L245), [`webBackends.ts`](../../../packages/app/src/features/backends/webBackends.ts#L412), [`workspace/tunnel.ts`](../../../apps/daemon/src/backend/workspace/tunnel.ts#L126), [`requestProxy.ts`](../../../apps/daemon/src/backend/workspace/requestProxy.ts#L85), [`remote/connection.ts`](../../../apps/desktop/src/main/remote/connection.ts#L409).

## How to keep the paths aligned

Use one source for route shapes and schemas consumed by the client, native handlers and remote adapters. Put relay eligibility, authorization, quotas and transport details alongside each shared contract as explicit policy. A new workspace operation should declare its remote policy, with unknown operations denied. The existing allowlist and native route implementations are good starting points. The draft family is a practical first conversion, followed by path resolution. Preserve stream, command deduplication and cancellation semantics across adapters.

Run the same scenarios against a disposable native daemon, the desktop proxy on the direct path, and the real backend relay. Use current client request builders and compare visible states and persisted results for equivalent authority. Keep one Space with different native project IDs and a second device to catch accidental fallback. The first scenario set should include a saved draft reopened and sent as plain text, a draft with attachments/comments where the surface is supported, a discarded draft, provider refusal, a lost response before/after commit, and reconnect. Extend to file links, Git, terminal and dev server controls. Run supported mixed-version combinations and assertions for explicit offline and revoked state. Use a separate SSH/Linux smoke check for forwarding, install, and restart; the direct proxy fixture alone does not exercise a live SSH server.

## Evidence and limits

Read and tested against worktree HEAD `007475960`. The worktree also contained unrelated Dev release, SSH update and device UI edits. None of the focused tests exercised their release or connection update flows. The production classifier probes used the committed draft and path policy. No live app, installed Docker 1, production relay or mixed-version test was run.

- `bun run --cwd packages/app test src/features/agents/EnrolledSpace.test.tsx src/features/chats/ComposerSendRecovery.test.tsx` — 31 passed, exit 0. The remote close test calls the production classifier for DELETE on a fixture transport; it does not send the first message through a real proxy.
- `bun test test/backend-daemon-tunnel.test.ts test/backend-real-adapter.test.ts --timeout 20000` from `apps/daemon` — 11 passed, exit 0. This covers the disposable real relay and main adapter. The tunnel's annotation PUT probe uses a simple ID and checks that the result is not 413. It does not establish successful state reads and writes for a persisted new draft.
- `bun run --cwd packages/protocol test src/backendWorkspace.test.ts` — 243 passed in the independent investigation. The production classifiers reproduced the new draft restriction and rooted-path mismatch separately. The native resolver returned a workspace-relative reference for the checkout's absolute `package.json` in the independent probe.
