# Native Desktop browser over Cloud — CLO-1010 feasibility proof

CLO-1010 feasibility check for CLO-1009 (part of CLO-544), 2026-12-27. An isolated Electron 45 process routed native `BrowserViews` traffic through Clowdy's unchanged Desktop `openBrowserProxy` and `configureBrowserProxy`, over a disposable TLS collaboration relay (`startBackend` + `BackendDaemonTunnel` + `TunnelRequestProxy` + `TunnelSocketBridge`) and an enrolled worker (`pairWithBackend` + `WorkerStore` + `BackendWorker` + `connectWorkspace` + `createWorkerTunnelHandler`) with no SSH and no published worker ports.

No repository production files were edited. A build-time Bun `onLoad` overlay (`adapter.ts`) applied four small temporary adaptations strictly inside the throwaway `/tmp/clowdy-1010.*` bundles.

## Reproduce

On macOS with the repository's pinned Electron, Bun 1.4.4, OpenSSL, and Docker using the cached `oven/bun:1.4.4` arm64 image (no network pulls). Run from the repository root:

```sh
bash .briefback/clo-281-browser-automation/research/cloud-browser-fixture/run.sh
```

Or under the shared test lock when coordinating with workspace suites:

```sh
clowdy with-lock tests -- bash .briefback/clo-281-browser-automation/research/cloud-browser-fixture/run.sh
```

The [runner](run.sh) creates a throwaway Docker bridge network, a disposable CA and leaf certificates for `relay.clowdy.test` (`127.0.0.1`) and `remote-worker.test`, and four containers:

- `relay`: runs the real `startBackend` with a fresh SQLite `BackendStore`, TLS on `:8443`, `BackendMachines`, and `BackendClientTrust`. Only this container binds a loopback host port (`127.0.0.1::<ephemeral>`).
- `worker-a`: runs the real `pairWithBackend`, `WorkerStore`, `BackendWorker`, `connectWorkspace`, and `createWorkerTunnelHandler`, plus deterministic worker-loopback HTTP/WS (`127.0.0.1:<httpPort>`) and HTTPS/WSS (`127.0.0.1:<tlsPort>`) marker servers (`remote-worker`). Zero published ports, zero `sshd`, outbound TLS WebSockets only. Enforces an explicit fail-closed destination allowlist (`CLOWDY_1010_ALLOW_TARGETS`) covering only the fixture's five test endpoints.
- `worker-legacy`: runs the unmodified production worker bundle (zero adapter patches) enrolled under the same owner to prove capability negotiation.
- `egress`: runs on the Docker bridge as `egress.probe.test` (zero published ports) and echoes the peer IP seen on incoming TCP connections.

All containers, the Docker network, disposable certificates, SQLite databases, and temporary Electron profiles are removed on exit.

## Test environment

- Repository revision: `205e6a6830eb46767a023cb8b471bb170fdb8cd9` (with untracked fixture files only under `.briefback/clo-281-browser-automation/research/cloud-browser-fixture/`; unrelated dirty files from sibling threads were untouched).
- Desktop host: macOS 27.3 (`26C60`) arm64, Electron 45.2.1, Bun 1.4.4, Node v26.14.0, Docker Engine 29.10.2.
- Containers: `oven/bun:1.4.4` (`sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d`, Linux arm64).

## Observable results

The verified run exited `0` and passed all 26 assertions:

| Area | Check | Observed result |
| --- | --- | --- |
| Capability negotiation | Adapted `worker-a` vs unmodified `worker-legacy` | Relay negotiated `browser-tcp` with `worker-a` and withheld it from `worker-legacy`. Opening `browser/stream` on `worker-legacy` returned HTTP `400`. |
| Admission & authorization | Bad bearer token | Rejected by relay (`401`). |
| Admission & authorization | Owner with unapproved client (`controllerRequired: true`) | Rejected by relay client trust (`403`). |
| Admission & authorization | Non-owner org member Bob (same team, own approved client) | Rejected by relay `authorizeWorkspace` (`404`); zero worker dials. |
| Admission & authorization | Cross-origin `Origin` header / wrong subprotocol | Rejected by relay (`403` / `400`). |
| Worker egress allowlist | Owner dialing disallowed loopback port or `blocked.invalid:80` | Rejected fail-closed by worker (`403`) before `net.connect`. |
| Desktop proxy auth | Unauthenticated proxy request & header stripping | Proxy returned `407`; worker observed `proxy-authorization` absent (`false`). Second unregistered Electron partition hit the proxy challenge and could not borrow credentials. |
| Local vs remote identity | Same `http://localhost:<port>/page` and `127.0.0.1` | Local Electron partition read `desktop`. Cloud-routed Electron partition read `remote-worker` for page document, subresource script, `fetch`, `DedicatedWorker`, `SharedWorker`, and `127.0.0.1`. |
| Remote-only named route | `remote-worker.test` HTTP, HTTPS (`CONNECT`), and WSS | Failed Desktop `dns.lookup`; succeeded through Cloud proxy over HTTP, HTTPS (with scoped leaf fingerprint verification), and WSS (3 round-trips). |
| Worker source address | `egress.probe.test` | Failed Desktop `dns.lookup`; egress container recorded `egress:192.168.117.4` (`worker-a`'s Docker IP, distinct from relay IP `192.168.117.2`). |
| Long-lived streams & flow control | Plain WS, secure WSS, and 1 MiB stream | Plain WS (`ws://localhost`) and WSS (`wss://remote-worker.test`) held open across 3 round-trips each. A 1 MiB download (4x the 256 KiB tunnel credit window) matched the worker's SHA-256 exactly. |
| Per-actor stream quota | Concurrent one-WS-per-TCP opens while idle tab is open | Hit existing `MAX_ACTOR_STREAMS=12` (`409 Too many tunnel requests`) after 8 new streams because the idle Electron tab still held 4 keep-alive tunnel sockets. |
| Session revocation | `POST /v1/session/revoke` on active owner token | Closed the live programmatic WS in `10.8 ms` and the live Electron WS abnormally (`code=1006, wasClean=false`); subsequent opens returned `401` (proxy `502`). |
| Worker generation replacement | Second worker peer connecting for same machine | `BackendDaemonTunnel.open` closed the previous peer (`1001`), dropping the live WS in `98.3 ms` (including `docker exec` startup); new requests resumed on the replacement peer. |
| Worker disconnect & retired proxy | `docker rm -f worker-a` + proxy lifetime abort | Live WS dropped in `58.5 ms`; relay returned `409` offline; proxy returned `502`; Electron HTTPS navigation failed with `ERR_TUNNEL_CONNECTION_FAILED` and HTTP returned `502` (never `desktop` or `remote-worker`); disabled proxy held its port returning `503`. |
| Machine revocation | `DELETE /v1/machines/:id` | Subsequent opens returned `404`. |
| Zero Desktop fallback | Desktop loopback counters across all remote & cutoff phases | `0` HTTP requests and `0` WebSocket upgrades reached Desktop's loopback marker during all remote checks and cutoff checks. |

## Controlled latency measurements

Measured inside the same run after 5 warmup iterations (N=25 for RTT checks, N=5 for 1 MiB transfer) using programmatic Node clients over the same unchanged `openBrowserProxy` implementation:

| Path | Operation | Min | p50 | p95 | Max | Mean |
| --- | --- | --- | --- | --- | --- | --- |
| Direct local `openBrowserProxy` (baseline, no relay) | New TCP + HTTP GET | 0.36 ms | 0.50 ms | 0.65 ms | 0.65 ms | 0.49 ms |
| Cloud relay + worker (one-WS-per-TCP) | New TCP + WS upgrade + auth + HTTP GET | 2.97 ms | 3.66 ms | 5.47 ms | 8.32 ms | 4.02 ms |
| Direct local `openBrowserProxy` (baseline, no relay) | Open WS echo RTT | 0.15 ms | 0.16 ms | 0.20 ms | 0.20 ms | 0.17 ms |
| Cloud relay + worker (steady state) | Open WS echo RTT | 0.32 ms | 0.37 ms | 0.51 ms | 0.52 ms | 0.41 ms |
| Cloud relay + worker (4x credit window) | 1 MiB HTTP download | 11.69 ms | 13.97 ms | 14.18 ms | 14.18 ms | 13.35 ms (~71.6 MiB/s p50) |

**Scope and confounders:** All four containers and Desktop ran on one macOS arm64 host over a local Docker bridge (~sub-millisecond wire RTT vs tens of milliseconds on a real WAN), and the disposable relay used SQLite (`BackendStore.openSqlite`) rather than deployed Postgres. The numbers isolate **local relay + worker protocol overhead**, not WAN latency:
- Steady-state forwarding through `TunnelSocketBridge` + `TunnelRequestProxy` credit chunks + `connectWorkspace` adds **~0.21 ms p50** over the local proxy baseline.
- Per-connection setup in one-WS-per-TCP adds **~3.16 ms p50** locally (and will add **1 extra WAN RTT + Postgres auth transactions per TCP connection** in production unless multiplexed over a persistent authorized WebSocket).

## Production reuse vs temporary adapter

### Passed unchanged

- Desktop main: `apps/desktop/src/main/remote/browserProxy.ts` (`openBrowserProxy`, `BrowserStreamConnector`), `apps/desktop/src/main/remote/browserSession.ts` (`configureBrowserProxy`), `apps/desktop/src/main/browser/browser.ts` (`BrowserViews`), `apps/desktop/src/main/browser/browserPermissions.ts`, `apps/desktop/src/main/security.ts` (`disableSpeculativeDns`).
- Relay core: `apps/daemon/src/backend/server.ts` (`startBackend`, protocol/origin guards, immediate `tunnel.sweep()` on mutating routes), `apps/daemon/src/backend/store.ts` (`BackendStore`), `apps/daemon/src/backend/machines/*` (`BackendMachines`, `authorizeWorkspace`), `apps/daemon/src/backend/clientTrust.ts` (`BackendClientTrust`), `apps/daemon/src/backend/workspace/tunnel.ts` (`BackendDaemonTunnel`, peer replacement, sweep), `apps/daemon/src/backend/workspace/requestProxy.ts` (`TunnelRequestProxy`, credit flow control, `ownerOnly`, `ensureContextFresh`, quotas), `apps/daemon/src/backend/workspace/authorization.ts`, `apps/daemon/src/backend/workspace/wire.ts`.
- Worker core: `apps/daemon/src/backend/worker/pair.ts` (`pairWithBackend`), `apps/daemon/src/backend/worker/store.ts` (`WorkerStore`), `apps/daemon/src/backend/worker/worker.ts` (`BackendWorker`), `apps/daemon/src/backend/worker/workspace.ts` (`connectWorkspace`, operation negotiation, binary credit framing, `ownerOnly` check).

### Temporary adapter (in-memory build overlay in `adapter.ts` only)

1. `packages/protocol/src/backendWorkspace.ts`: added `browser-tcp` (`GET /v1/browser/stream?host=&port=`, `transport: 'websocket'`, `ownerOnly: true`, `body: 'bytes'`).
2. `apps/daemon/src/backend/workspace/socket.ts`: added `'browser-tcp'` mode to `TunnelSocketBridge` accepting binary frames up to 64 KiB and rejecting text frames.
3. `apps/daemon/src/backend/http/routes/machines.ts`: matched `rest === 'browser/stream'` with subprotocol `clowdy.browser.v1` in `handleDaemonTunnelRequest`.
4. `apps/daemon/src/backend/worker/tunnel.ts`: added `openBrowserTcpTunnel` dispatching `browser-tcp` in `createWorkerTunnelHandler`, dialing `node:net.connect` only for targets in `CLOWDY_1010_ALLOW_TARGETS` with backpressure wired to `controller.desiredSize` and `socket.write` drain.

## Smallest production contract remaining for CLO-1011

The proof shows Clowdy's existing relay and worker tunnel already provide nearly everything needed (enrollment identity, client trust, owner-only checks, generation replacement, credit backpressure, and immediate revocation sweep). Four concrete protocol findings should shape CLO-1011:

1. **Multiplex streams inside one authorized browser WebSocket (or separate browser stream quota).** One-WS-per-TCP collided with `MAX_ACTOR_STREAMS = 12` after a single idle Electron tab kept 4 connections open, which would starve `interactive`, `terminal-stream`, and `fs-watch-socket` on the same machine and pay an extra WS upgrade + DB auth round-trip per TCP connection. A single authorized, owner-only `browser-tunnel` WebSocket per Desktop proxy carrying multiplexed TCP streams (stream open/open-ok/open-err/data/credit/eof/rst frames, reusing the relay's TLS + bearer + client-trust + revocation sweep with no custom crypto) avoids both problems.
2. **Keep destination hosts out of HTTP query strings.** Putting `host` and `port` inside the post-upgrade stream-open frame instead of `/v1/browser/stream?host=...&port=...` prevents visited hostnames from appearing in relay or reverse-proxy URL logs.
3. **Do not cancel `input` before returning an error `Response` in worker tunnel handlers.** In `apps/daemon/src/backend/worker/workspace.ts:315`, `creditedStream`'s `onCancel` aborts `entry.abort`, and line 189 (`if (entry.abort.signal.aborted) return`) silently drops the `Response` if the handler cancelled `input` synchronously before returning a `403`/`502`. Handlers must return the failure `Response` and let `workspace.ts`'s `finally` block end `entry.upload`.
4. **Define explicit worker egress policy, limits, and Desktop route binding.** CLO-1011 must replace the fixture's test-only `CLOWDY_1010_ALLOW_TARGETS` with the real owner-only worker egress policy (including any local-service boundary rules, per-session stream/byte/connect-timeout limits, and explicit Desktop route lifecycle binding to `WorkspaceConnection`).

## Limits of this proof

- Local Docker bridge only: no deployed Linux server, no real WAN RTT, no Postgres `BackendStore`, and no public internet egress.
- Standalone `openCloudBrowserProxy` + `configureBrowserProxy` in an isolated Electron script; `WorkspaceConnection`, `BackendService`, and the Browser panel UI were not modified or wired (scoped to CLO-1012).
- Uses the same stock Electron 45.2.1 runtime as the native SSH proof; WebRTC TCP DNS containment remains tracked under CLO-982, and agent admission remains disabled.
- Checked macOS arm64 only (Windows Desktop proxy/TLS behavior remains unchecked here).
