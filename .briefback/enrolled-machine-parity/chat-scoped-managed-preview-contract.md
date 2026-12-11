# Managed preview for an exact routed chat

> Superseded ownership decision: the user chose local parity, allowing configured external loopback processes without OS listener proof. See `chat-scoped-preview-evidence.md` for the implemented HTTP-only contract. The ownership prerequisite below is historical, not a current blocker.

Source-only design after server slice `1a6439cb7`, 2026-12-11. No source implementation, tests, live host, Electron session, restart, commit or PR was performed for this research.

## Product decision — match local behavior

The user explicitly selected matching the local Browser behavior. An authorized full-workspace session may open the selected chat's configured loopback development endpoint even if another process owns its port. Process/listener ownership proof is therefore no longer a prerequisite. The authority is the current readable chat, canonical place and configured entry, with a pinned endpoint and current session authorization. The worker resolves the endpoint from configuration; the caller cannot choose a host, port or arbitrary network destination. Configuration changes, selection changes and revocation invalidate the access. The managed-only proposal below is retained as historical research; its listener-ownership constraints are superseded by this decision. Other browser isolation, redirect, lifecycle and destination constraints still apply.

## Recommendation and prerequisite

Add a separate negotiated preview capability bound to a readable backend chat, its full-machine workspace session, exact canonical place and one running configured **server generation**. Do not open the remote `ServerInfo.url` in the desktop browser: `localhost` there means the desktop, and a configured link may point anywhere.

First add a native managed-listener authority primitive. The current code proves that Clowdy started a terminal and that a configured port answers; it does **not** prove that the answering listener belongs to that terminal's process tree. A live shell can remain after its web child exits while another process takes the port. `status: 'running'`, a non-null terminal ID, the configured port and the start-time external-port check are insufficient relay authority. Never enable preview for such a row merely because it looks managed.

The primitive must return an opaque run generation and a dial operation that either reaches a listener attributable to that generation or refuses. It must fail closed on platforms where that attribution cannot be established. A TCP port-to-PID snapshot alone still races with connection establishment. Options requiring a concrete implementation assessment are OS-specific verification tied to the actual established connection and process start identity, or an explicit server integration/socket-activation mechanism that keeps the endpoint under a supervisor's ownership. Arbitrary existing development commands cannot be assumed to implement an authenticated per-run challenge. Do not substitute PID numbers without start identity: they are reusable. A portable secure implementation is a prerequisite, not something the existing server list already supplies.

## Existing sources and seams

| Source | Evidence and implication |
| --- | --- |
| `apps/daemon/src/servers/service.ts`, `ServerRun`, `#alive`, `#answers`, `#holderOf` | Run records hold project/folder/workspace, name, terminal ID, entry fingerprint and monotonic start time. Readiness is TCP probing; holder labels are inferred from run configuration and terminal liveness, not socket ownership |
| Same file, `start`, `stop`, `#serialize`, `#end`, `#release` | Per-place/name lifecycle serialization and one-shot admission exist. Process stopping uses the owned terminal/process group. Preview leases must invalidate before termination/release and must not survive a restart under the same name |
| `apps/daemon/src/servers/config.ts`, `packages/protocol/src/servers.ts` | Entries can be servers, commands or arbitrary configured links. Worktree config may fall back to the folder, but execution uses the worktree. Only a running server with an attributable listener is previewable; commands without a listener and links are excluded |
| `apps/daemon/src/backend/worker/servers.ts`, `binding.ts` | Existing chat-addressed server operations resolve current membership and exact native place and compare expectedPlace. Reuse this authority, not caller-local IDs |
| `apps/daemon/src/backend/workspace/sessions.ts`, `worker/workspace.ts`, `workspace/wire.ts` | Full-machine sessions, readable-chat authorizers, finite negotiated operations, one-shot mutation admission, cancellation and credited streams are reusable. The existing native header allowlists are deliberately too narrow for a browser proxy |
| `apps/desktop/src/main/backends/workspaceConnection.ts` | Existing API adapter accepts app-origin, token-authenticated finite routes and terminal-only WebSocket upgrade. It is not a browser-origin gateway and must not be widened into one |
| `apps/desktop/src/main/browser/browserAddressPolicy.ts`, `browser.ts` | Ordinary browser URLs allow web navigation. Browser tabs use a supplied Electron Session and support popups/downloads. A managed preview needs a dedicated restricted session/request policy, not the ordinary browser policy with a changed address |
| `apps/daemon/src/browser/broker.ts` | Agent browser leases own desktop tabs by run/chat; they are not remote HTTP routing authority and must not authorize a preview destination |

## Proposed finite lease contract

Under the existing workspace session:

- `POST spaces/:space/chats/:backendChat/preview-leases` with strict `{expectedPlace, name, expectedRunGeneration}`. No URL, host, port, command or local path. Obtain generation from the native-managed server listing, not a caller invention
- `DELETE .../preview-leases/:lease` closes the preview only, never stops the server
- A negotiated `chat-preview-http` operation carries a request for that lease: strictly parsed **origin-form** path/query, approved method and bounded browser headers. The destination is absent from the message; worker dials only the native authority attached to the lease
- Later, a separately negotiated `chat-preview-websocket` operation upgrades a path on the same pinned endpoint for HMR. It is not the native terminal WebSocket route

Lease identity is `{backendId, account/userId, machineId, sessionId, peerGeneration, spaceId, backendChatId, canonicalPlaceFingerprint, serverName, runGeneration, endpointAuthorityGeneration}`. All identities are independently verified; expectedPlace and expectedRunGeneration only reject stale UI selection. The server name may be shared by chats using the same place, but a lease remains bound to the requesting chat's visibility.

Opening does not start a server, choose a port or import credentials. Require full workspace owner/granted access plus readable chat, current canonical machine/place, current configuration fingerprint, live owned process and attributable listener. Refuse pending/not-ready/missing/offline/changed/external endpoints explicitly. The backend and worker each keep opaque lease state; no durable outbox or automatic replay. An old backend/worker without negotiation refuses.

## Browser-facing gateway

Use a dedicated loopback listener/origin per lease in desktop main, with a fresh nonpersistent Electron storage partition. Bind only loopback, enforce exact Host and origin/initiator policy, and authorize requests by the actual managed WebContents/session. Do not place backend tokens, worker credentials or a reusable API bearer in page-visible URLs, JavaScript or forwarded headers. A random URL path alone is not sufficient isolation for absolute-root assets or untrusted local callers.

Map the entire dedicated origin root to the one server. This supports root-relative assets without prefix rewriting and avoids sharing cookies/localStorage between servers or lease generations. Start at the configured server URL's path/query only after parsing it as the same native-managed endpoint; the caller cannot supply another origin. Never rewrite HTML or arbitrary JavaScript to guess asset destinations.

Initial HTTP scope: `GET` and `HEAD`, bounded headers/body sizes, no CONNECT, TRACE, absolute-form targets, userinfo, backslash authority tricks or caller Host. Preserve browser request path semantics needed by web apps, while preventing its syntax from selecting an authority. Forward only reviewed HTTP headers. Strip hop-by-hop headers, proxy headers, backend authorization, and Clowdy API headers. Handle compression/content-length consistently and enforce backpressure/deadlines. Later form/API methods require an explicit reviewed extension; GET itself may cause app-side effects and is not a read-only application guarantee.

Do not follow upstream redirects automatically. Rewrite only redirects to the exact pinned origin into the lease's origin; reject other origins/schemes, including redirects to a different localhost port. Relative redirects remain within the gateway. Apply the same authority guard to every navigation, subresource, fetch, frame, popup, download and WebSocket, so an absolute `http://localhost:other` URL cannot reach the desktop or another service. Cross-origin CDN/API/OAuth dependencies are initially blocked and reported unsupported. This is deliberately narrower than a general browser; adding external web access must be a distinct policy and must never inherit the remote-machine lease.

Cookies belong only to the lease partition/origin. Rewrite upstream Domain/Path conservatively to the dedicated origin and do not import desktop browser cookies. Secure cookie behavior over loopback HTTP and upstream HTTPS trust need explicit handling rather than silent weakening. Do not disable TLS validation globally; first version can limit managed listeners to HTTP until scoped HTTPS trust is designed. Permissions, browser capture, filesystem downloads, service workers and persistence need dedicated defaults; disable service workers initially so they cannot keep serving cached preview content after lease loss.

For HMR, keep path/subprotocol/frame limits, backpressure and revocation on a distinct reviewed WebSocket channel. Rewrite browser Origin to the pinned upstream origin only inside that gateway. Do not expose arbitrary upgrade targets or reuse terminal framing. Frameworks hardcoding another HMR host/port need configuration to the gateway; do not silently relay their suggested destination. A first HTTP-only version must state HMR unsupported rather than advertise full preview parity.

## Revocation and lifecycle

Check session/peer/chat authority on lease creation and every HTTP or upgrade admission. Worker rechecks membership, canonical mapping and exact run/listener generation before dialing and before releasing response headers. Close active HTTP bodies, sockets and gateways on grant/session/credential/chat-visibility/Space membership loss, worker peer replacement, server stop/restart/config change, process/listener ownership loss or place deletion/remap. Lease expiry is short, renewed only while authorized; a lost backend connection fails closed.

Invalidate the endpoint generation before native stop/release and before publishing a replacement process. Never reconnect a stale lease to a new run or reused port. A page may have already received bytes; revocation cannot erase those. Clear the dedicated partition, navigate the view to an unavailable page and discard its streams/cache. Reselecting requires a fresh lease. No request, navigation mutation, server start or WebSocket frame is replayed automatically.

## Implementation order and acceptance

1. Native run generations, lifecycle invalidation and verified listener dial authority. Disposable tests: child exit while parent shell lives, external process taking the port, PID/port reuse, two worktrees with the same configured name/port, stop/restart and unsupported-platform refusal
2. Finite protocol lease and worker/backend authorization using existing exact binding; test private other chat, scoped/no-grant denial, wrong machine/Space/backend, stale place/generation, queued revoke, peer replacement and lease expiry
3. Backend credited HTTP channel for one endpoint, GET/HEAD only; test parser tricks, redirects, Host/Origin/header isolation, large responses/cancellation and no secret leakage
4. Dedicated desktop gateway and restricted browser partition, then HMR separately. Focused programmatic gateway/browser-policy tests can precede user-deferred final Electron acceptance. No renderer work belongs to this research turn

Remaining decisions: secure platform-specific listener attribution, first supported HTTP/HTTPS scope, external dependency policy, cookie/storage handling, and whether first release includes HMR or clearly labels an HTTP-only preview. These are implementation and product choices; none authorizes scoped-member access or arbitrary destination forwarding.
