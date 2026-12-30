# Native Desktop browsing over SSH

CLO-932 feasibility check for CLO-544, 2026-12-25. An isolated Electron process ran the current Clowdy BrowserViews and BrowserAgent with separate sessions for Desktop and two SSH peers. The fixture constructed the sessions and supplied actions directly to BrowserAgent. The Clowdy daemon, saved environment selection, authorization and remote action socket were outside this path.

## Reproduce

On macOS, use the repository's pinned Electron, Bun, OpenSSH and Docker with the cached `clowdy-test-host:latest` and `oven/bun:1.4.4` arm64 images. Run from the repository root.

```sh
clowdy with-lock tests -- bash .briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh
```

The [runner](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh) creates a throwaway Docker bridge, two Ubuntu peers and a separate egress listener. It generates a client key, an independent host key per peer and a fixture certificate. OpenSSH checks the expected host key and limits forwarding to the fixture's destinations. Each remote Electron partition uses one fixed route with Chromium's `<-loopback>` override. The fixture holds the Electron-facing proxy ports for the duration of the process. The HTTPS check trusts only the fixture leaf fingerprint and hostname in one session. The runner removes the containers, bridge, identities and temporary Electron profile on exit.

## Test environment

- Source at `0abf5f75c06444797a3b2e11045360139d06745f` with the three added fixture files. Production source came from that revision.
- Desktop on macOS 27.3 (26C60) arm64, Electron 45.2.1, Chromium 156.0.8078.75, OpenSSH 10.6p1 and Docker Engine 29.8.2.
- Peers on Ubuntu 24.04.5 LTS arm64, OpenSSH 9.6p1 Ubuntu-3ubuntu13.20 and Bun 1.4.4. SSH image ID `sha256:d621efe4e68cd8606e4ab57d08423fa8ac41e8b4b9d24f28f27f4325f52aa5d8`. Egress image ID `sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d`.

## Results

The original CLO-932 run exited 0. The sections below document later changes to the same fixture.

| Check | Observable result |
| --- | --- |
| Same localhost URL and port | The Desktop partition read `desktop`. The native tab on peer A read `remote-a` from both `localhost` and `127.0.0.1`. |
| Hidden panel | On that same native tab, BrowserAgent observed the fixture button by accessibility reference and clicked it. The page recorded the click while the views reported the panel hidden. |
| Browser requests | The page script, fetch, DedicatedWorker, SharedWorker, Service Worker and WebSocket received the A marker. HTTPS and secure WebSocket also received A through the scoped fixture certificate check. |
| Host resolution and egress | A name from the A container's hosts file and an alias from Docker's embedded DNS failed Desktop lookup and loaded in A's session. The separate DNS-named endpoint recorded A's Docker bridge source address. |
| SSH identity and storage | OpenSSH rejected a deliberately wrong pinned host key. With the correct keys, A and B each returned their own marker. Cookies for the same origin were isolated between Desktop and A and between A and B. |
| Lost connection | After starting B and killing A's container, A's open WebSocket closed abnormally. New A navigation reported `ERR_SOCKS_CONNECTION_FAILED` and A's fetch, worker requests and new WebSocket failed. B still reached its peer. The Desktop listener recorded zero new HTTP requests or upgrade attempts during the remote checks. |

An early run returned `DIRECT` immediately after awaiting Electron's `setProxy`. The fixture now calls `forceReloadProxyConfig` and asserts the exact SOCKS route before constructing a remote view or navigating. Later runs checked behavior at the actual listeners. Keep a readiness gate when implementing session setup. [Electron session API](https://www.electronjs.org/docs/latest/api/session), [Chromium proxy rules](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md#overriding-the-implicit-bypass-rules).

## Remaining production checks

- Check Clowdy's actual environment switch and reconnect against peer and connection identity, including old tabs and workers, daemon restart and revocation. The second fixture session was constructed independently while A was live. The browser-facing relay port remained bound, but still dialed the upstream SSH port. That port became vacant and was never reassigned during the check. The fixture's OpenSSH SOCKS listener had no per-client authentication.
- A Docker bridge confirms source attribution on the peer's route for the controlled request. Public egress through a deployed remote machine, Windows, and other Clowdy transports still need coverage. HTTPS and WSS were exercised while connected.
- WebRTC, QUIC, WebTransport, speculative DNS, and other traffic outside the measured HTTP(S) and WebSocket flows still need containment checks. Chromium's SOCKS5 path carries TCP and provides no SOCKS authentication. [Chromium SOCKS5 documentation](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md#socks-v5), [Earlier network isolation investigation](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/index.md).
- Check persistent login across process restarts, visible UI, real remote command admission, and takeover with outstanding input. Remote agent actions remain disabled in the product.

## Follow-up on the devices worktree

For CLO-934, the fixture ran one foreground SSH process for each peer. Each process owned a fixed port forward to a marker server and a SOCKS listener on a Unix socket in a private directory. The fixture changed A's working alias to point to B after both connections started. Both forwards still reached A and B respectively. After killing A, its fixed forward and browser navigation failed, existing WebSocket traffic stopped, and both of B's forwards still answered. The browser-facing relay stayed bound to the same port. [OpenSSH forwarding options](https://man.openbsd.org/ssh#D).

On OpenSSH 10.6p1, an exploratory attempt to attach the Unix SOCKS forward to an existing master using `-O forward` exited 255 with `Invalid forwarding request`. Passing both forwards when starting the foreground process worked. Keep both forwards on the same authenticated carrier when integrating the product path.

An opt-in DNS containment check was added for CLO-935. The following command now checks the startup policy introduced by CLO-979.

```sh
clowdy with-lock tests -- env CLOWDY_CHECK_BROWSER_DNS_PREFETCH=1 bash .briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh
```

Before the startup policy, the macOS arm64 run on Electron 45.2.1 exited 1 because Chromium attempted a Desktop DNS transaction for the proxied tab's speculative DNS hint. The local control attempted a DNS transaction too. Ordinary navigation to the remote-only name through SOCKS passed. An exploratory response-header override with `X-DNS-Prefetch-Control: off` on the remote session still logged transaction attempts in the page and an inline frame. The check reads Chromium's network log during a 2.5-second window and records transaction attempts. The names use the reserved `.invalid` suffix and the fixture deletes Chromium's diagnostic log with the temporary profile.

## Proxy implementation and containment checks

CLO-973 replaces the fixture's unauthenticated TCP relay with the main-process HTTP proxy reused from the earlier remote browser prototype. It accepts HTTP, HTTPS tunnels and WebSocket upgrades after authentication and makes connections through the carrier's private SSH SOCKS socket. Test clients without credentials receive 407. The remote HTTP listener does not receive the proxy credentials. Aborting a route stops current and pending traffic and continues to hold its local port, which returns 503. This keeps an old browser context from reaching a replacement listener. The fixture can revoke the proxy while the daemon-port forward is still healthy.

The following independent containment experiments used `fa98402024fc23d71f18b7b8c505f8186727138e` on macOS arm64 with Electron 45.2.1, plus temporary fixture changes.

- A remote-only renderer setting, `--blink-settings=dnsPrefetchingEnabled=false`, suppressed the measured speculative DNS resolution in the active document, an out-of-process cross-origin frame, and its HTTP Link header. The direct Desktop control still attempted resolution. The DNS-only full fixture exited 0. Apply renderer preferences when creating child tabs and popups, whose new web contents did not inherit the custom argument in the fixture. [Blink DNS prefetch check](https://github.com/chromium/chromium/blob/156.0.8078.75/third_party/blink/renderer/core/loader/preload_helper.cc#L295-L325).
- `disable_non_proxied_udp` suppressed the measured WebRTC STUN request, but the TCP TURN case logged a Desktop DNS query attempt and the run exited 1. The test used synthetic names and Chromium NetLog metadata. [Chromium WebRTC resolver](https://github.com/chromium/chromium/blob/156.0.8078.75/services/network/p2p/socket_manager.cc#L357-L369).
- Adding an enforced `Connection-Allowlist` response policy blocked WebRTC in an ordinary document and popup. When tried with a frame generated by a service worker, Chromium terminated the renderer with a bad Mojo message. This reproduced when the synthetic frame exercised WebRTC on its own. The response policy is unsuitable as the release boundary for this feature. [Chromium interface controls](https://github.com/chromium/chromium/blob/156.0.8078.75/content/browser/browser_interface_binders.cc#L968-L1011).

## Speculative DNS in new tabs

CLO-979 extended the fixture to cover a native child tab and an out-of-process cross-site frame. With per-view arguments, the child tab's new renderer did not receive `dnsPrefetchingEnabled=false`, even when main requested it in the window-open handler. The frame and opener passed, and the child tab logged a speculative DNS query attempt. Setting the same Blink preference before Electron creates any renderer passed with the existing SSH proxy. Normal DNS on Desktop still produced a lookup. The process-level preference disables speculative DNS for the whole Desktop app, including local browser tabs. It does not change how normal navigation resolves names.

Use the opt-in DNS command above to check the current startup policy. It includes a direct Desktop DNS lookup as a positive control and measures speculative requests from local and SSH-backed pages, the cross-site frame, and the child's HTTP Link header. The main process runs the same startup function in the fixture and in the app. The WebRTC TURN case remains a separate containment issue.

## Authentication and lifetime of the SSH carrier

CLO-981 runs the production `RemoteConnection`. Each disposable peer serves a fixture `daemon.json`, `/v1/health` and authenticated `/v1/power`. Discovery and forwarding use the same resolved account and host-key lookup in a private copy of Clowdy's trust file. Verification of the daemon and the browser's SOCKS requests go through private sockets on the same foreground OpenSSH process. The ordinary daemon-only connection keeps its existing path.

The macOS arm64 run with speculative DNS checks verified the following conditions.

- OpenSSH respects a host-key revocation and rejects a different saved peer when the SSH configuration changes between discovery and forwarding.
- Both A forwards stay on A if its SSH configuration changes after adoption. B stays on B.
- Revoking A's proxy closes its live WebSocket. Restarting the carrier gives A a working replacement while the previous proxy's reserved port still rejects requests. B remains reachable throughout. The Desktop listener receives zero requests from either remote partition.

The result covers one adopted connection generation at a time, with a stand-in daemon. Before putting a device profile on a new generation, the app must revalidate the enrolled device binding on that generation. The production device selector and public egress remain unverified.

## WebRTC containment on Electron 46 beta

CLO-982 checked an upstream candidate on macOS arm64 using Electron 46.0.0-beta.8 (Chromium 160.0.8195.45). Chromium now handles the mDNS interface when the response policy rejects WebRTC, so the service-worker-generated frame no longer terminates its renderer. Desktop still attempted a DNS lookup in the controlled WebRTC check. The ordinary HTTP proxy and the startup DNS-prefetch policy cover different traffic. [Electron release](https://github.com/electron/electron/releases/tag/v46.0.0-beta.8) · [Chromium mDNS interface](https://github.com/chromium/chromium/blob/160.0.8195.45/content/browser/renderer_host/render_frame_host_impl.cc#L18706-L18721).

Keep native routing disabled until the release build enforces the network boundary for the entire routed session. The acceptance check requires zero Desktop-originated DNS, TCP or UDP from the routed session outside its designated proxy, with active local controls and ordinary browser behavior including service workers. It must hold for new frames and tabs, during reconnect and after revocation. Replacing an individual page's policy or intercepting its requests through a debugger cannot serve as the release boundary.

The pinned Chromium build exposes `RTCPeerConnection` without a Blink runtime feature guard on the interface. Electron's Blink feature list therefore cannot disable it as a per-view toggle. [Pinned Chromium interface](https://github.com/chromium/chromium/blob/156.0.8078.75/third_party/blink/renderer/modules/peerconnection/rtc_peer_connection.idl#L58-L65) · [Electron web preferences](https://www.electronjs.org/docs/latest/api/structures/web-preferences).

Apple's documented per-app VPN rules apply to managed macOS apps. An app proxy extension also requires a Network Extension entitlement. Those controls concern application sockets. An OS-level approach would need to distinguish the processes that serve routed tabs from the processes that serve ordinary Desktop sessions, then verify separation at that boundary. [Apple per-app routing](https://developer.apple.com/documentation/networkextension/routing-your-vpn-network-traffic#Route-network-traffic-to-and-from-specific-apps) · [Apple app proxy provider](https://developer.apple.com/documentation/networkextension/neappproxyprovider).

## WebRTC DNS release check

```sh
clowdy with-lock tests -- env CLOWDY_CHECK_BROWSER_DNS_PREFETCH=1 CLOWDY_CHECK_BROWSER_WEBRTC_DNS=1 bash .briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh
```

CLO-982 ran this check at `748c7200d` with the updated `electron.cjs` fixture on macOS 27.3 arm64, Electron 45.2.1 and Docker Engine 29.10.2. The controlled egress listener saw peer A's Docker bridge address. The 15 preceding checks passed, and the same command with only the prefetch flag exited 0. The full command exited 1 because both the direct control and the tab on peer B logged Desktop Chromium DNS transactions for separate reserved fixture names. Peer B's tab had Electron's `disable_non_proxied_udp` policy enabled before navigation. NetLog records resolver activity and does not measure packets or the device's public IP. Stock Electron should fail this opt-in check until isolation is in place.

Two experiments used scratch profiles and the same stock Electron build:

- Startup host resolver mapping suppressed the tagged lookups for both the routed tab and the ordinary local control while the tunneled navigation and egress checks passed. Chromium reads these mappings from the process command line. A global mapping would also affect local tabs, so it cannot supply isolated routing per profile. [Chromium resolver configuration](https://github.com/chromium/chromium/blob/156.0.8078.75/services/network/network_context.cc#L2980-L2998).
- A separate Electron process inside `sandbox-exec` with only one outbound loopback port allowed could not start its Chromium network and GPU services. Electron exited via `SIGTRAP` after the child sandbox initialization failed with `Operation not permitted`. The same program without the outer sandbox passed through both the loopback proxy and the direct control listener. The experiment kept Chromium's sandbox enabled.

The native product tab still uses Desktop networking. A possible upstream change is a per-session Electron option that disables peer networking in the selected browser context, including the P2P socket manager and mDNS responder. Validate it in the released runtime with new frames, new tabs, service workers and an ordinary local control. Verify all other required network channels before enabling device routing. The device-hosted mode can proceed with a separate browser runtime and keeps its own acceptance checks.

### Orca's current Electron version

Orca revision `e7fb28c121ec42083038fdb9f6ba2b1f76973a81` configures fixed SOCKS5 in a separate partition for each SSH target and profile and verifies the route before admitting the partition. Its routed guest sets `disable_non_proxied_udp` and closes if Electron rejects the setting. Its separate local-profile WebRTC check excludes routed partitions. Orca pins stock Electron 45.8.2. [Partition setup](https://github.com/stablyai/orca/blob/e7fb28c121ec42083038fdb9f6ba2b1f76973a81/src/main/browser/routing/local-host-partitions/local-ssh-browser-partitions.ts#L126-L181), [guest policy](https://github.com/stablyai/orca/blob/e7fb28c121ec42083038fdb9f6ba2b1f76973a81/src/main/browser/network/egress/browser-route-webrtc-policy.ts#L7-L20), [local probe](https://github.com/stablyai/orca/blob/e7fb28c121ec42083038fdb9f6ba2b1f76973a81/src/main/browser/network/egress/local-browser-webrtc-proxy-probe.ts#L41-L47), [runtime pin](https://github.com/stablyai/orca/blob/e7fb28c121ec42083038fdb9f6ba2b1f76973a81/package.json#L327).

On 2026-12-27, the unchanged Clowdy fixture at `869aea7cc00e8c4bdf9175e0015ce0dc0b315275` used the official macOS arm64 Electron 45.8.2 release (Chromium 156.0.8078.159) through `ELECTRON_OVERRIDE_DIST_PATH`. The archive's SHA-256 matched the GitHub release asset. On macOS 27.3 with Docker Engine 29.10.2, the command above passed navigation, proxy authentication, worker, speculative DNS, remote egress marker and disconnect checks. The final WebRTC assertion failed (exit 1). NetLog recorded a Desktop DNS transaction attempt for both the routed tab's reserved TURN hostname and the local control. This compares the routed-tab policy on Orca's pinned Electron version using Clowdy's SSH fixture. It did not run Orca or capture network packets. [Electron release](https://github.com/electron/electron/releases/tag/v45.8.2).

## Route setup before browser views

The fixture now uses `configureBrowserProxy` in Desktop main. It assigns a fresh fixed proxy to one idle Electron profile, reloads Chromium's configuration, closes old connections and checks HTTP, HTTPS, WebSocket and secure WebSocket routes. The authentication handler responds only to challenges from the configured profile. The same lifetime disables the proxy and removes that profile's credentials. The SSH proxy owner still holds its port after revocation.

At `4c7406f02` with `browserSession.ts`, `browserSshProxy.ts`, and the two fixture files updated, all 16 checks passed on macOS 27.3 arm64 and Electron 45.2.1 with `CLOWDY_CHECK_BROWSER_DNS_PREFETCH=1` (exit 0). The new negative check confirms that a second partition cannot register the same proxy. Its navigation reaches the proxy's authentication challenge with no credentials and fails to load the peer page. Desktop typecheck and scoped Biome passed. These checks use isolated profiles, an already authenticated worker profile and a stand-in daemon. They do not enable the Browser panel or establish WebRTC containment.

### Worker proxy authentication after a cache reset

On macOS 27.3 arm64 with Electron 45.2.1 (Chromium 156.0.8078.75), a SharedWorker could fetch from the SSH peer after its tab authenticated. After `clearAuthCache`, the same worker's fetch failed with an unauthenticated proxy challenge. Electron reported no `WebContents` for the challenge, so the profile-scoped login handler could not use it to identify the profile.

A main-process `net.request` bound to the same session answered its own challenge with credentials validated by the active proxy. The same SharedWorker fetched from the peer again, and the Desktop listener at the same host and port received zero remote requests. This check uses a fixture URL on the peer and leaves recovery unimplemented in the product. For native integration, a trusted main-process operation can seed the session's proxy credentials before exposing views. Challenges without a known session still fail closed.

The standard fixture with `CLOWDY_CHECK_BROWSER_DNS_PREFETCH=1` also passed. It disables animation throttling on the test view after confirming the agent has a background surface, so the off-screen cursor receives frames while the panel is closed.

```sh
clowdy with-lock tests -- env CLOWDY_CHECK_BROWSER_WORKER_AUTH=1 bash .briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh
```

## Candidate Electron profile boundary

In Chromium 156.0.8078.75, the embedder's frame binder hook runs after Chromium registers `P2PSocketManager` and `MdnsResponder`. Mojo replaces earlier registrations for the same interface. Electron can use its browser context to install no-op services for an opted-in session without changing Chromium source. Fix the choice when creating the partition. Electron reuses existing contexts before reading new creation options. [Chromium binders](https://github.com/chromium/chromium/blob/156.0.8078.75/content/browser/browser_interface_binders.cc#L1508-L1518), [Mojo binder map](https://github.com/chromium/chromium/blob/156.0.8078.75/mojo/public/cpp/bindings/binder_map.h#L78-L87), [Electron hook](https://github.com/electron/electron/blob/v45.2.1/shell/browser/electron_browser_client.cc#L2144-L2186), [Electron context creation](https://github.com/electron/electron/blob/v45.2.1/shell/browser/electron_browser_context.cc#L972-L982).

Keep the replacement interfaces bound so the renderer can complete its requests. A missing interface can terminate the renderer, and a disconnected P2P service can trigger rebinds. The P2P stub should return empty address and interface lists and refuse sockets. The mDNS stub should return no advertised name. Newer Chromium already uses such an mDNS stub for its document policy. [Missing interface handling](https://github.com/chromium/chromium/blob/156.0.8078.75/content/browser/renderer_host/render_frame_host_impl.cc#L8068-L8072), [P2P reconnect](https://github.com/chromium/chromium/blob/156.0.8078.75/third_party/blink/renderer/platform/p2p/socket_dispatcher.cc#L137-L154), [Chromium mDNS stub](https://github.com/chromium/chromium/blob/160.0.8195.45/content/browser/renderer_host/no_op_mdns_responder.cc).

The candidate requires the Electron build toolchain. The test Mac has Xcode and the release binary. It has 72 GiB free and no build checkout or depot tools available. Test a candidate in the disposable fixture using `ELECTRON_OVERRIDE_DIST_PATH`. Require no Desktop-originated WebRTC activity for the routed partition, normal WebRTC in the local control, and renderer survival through ordinary, cross-origin and service-worker-generated documents. The other network paths still require their own acceptance checks. [Electron build instructions](https://github.com/electron/electron/blob/v45.2.1/docs/development/build-instructions-gn.md#L217-L239), [runtime override](https://github.com/electron/electron/blob/v45.2.1/docs/api/environment-variables.md#L234-L242).
