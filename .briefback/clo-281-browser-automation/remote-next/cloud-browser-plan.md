# Native Desktop browser over Cloud

**Feature:** CLO-1009, part of CLO-544. The existing Desktop Browser renders locally when the selected device is connected to Clowdy through Cloud alone. The device opens the site's connections. No SSH setup or inbound port is required. A verified direct SSH route remains preferred when available. The web client uses the [device-hosted browser](hosted-browser-plan.md).

The Desktop proxy in `apps/desktop/src/main/remote/browserProxy.ts` accepts an authenticated, cancellable byte-stream connector. The enrolled device makes an outbound worker connection. The relay uses that connection with per-actor admission, binary flow control and revocation checks. CLO-1011 added the Desktop browser tunnel in `e26537d2e`.

## CLO-1010 — Prove the relay path

- [x] Exercise a disposable relay and its enrolled worker with no SSH. A native Electron tab reached device loopback, device-only DNS names, HTTPS and secure WebSockets through the enrolled worker. A separate endpoint saw the worker's bridge address. Worker replacement and access revocation stopped active streams, and the Desktop control listener received no remote traffic.
- [x] [Record the 26 checks and the run command](../research/cloud-browser-fixture/report.md). The isolated trial used a local Docker bridge and a SQLite relay on macOS arm64. Its temporary adapter opened one WebSocket per TCP connection. A single idle tab held several connections and quickly consumed the actor's shared stream quota.

## CLO-1011 — Admit and revoke the browser connection

Depends on CLO-1010. Use a versioned, Desktop-only browser-tunnel operation scoped to the selected enrollment and authorized device owner. Carry multiple TCP flows in one authenticated WebSocket per browser route. Use the existing tunnel admission, client trust, data framing and flow control where applicable. Send destinations inside the established connection and keep them out of request URLs and logs. Bound per-flow and total resources and close active streams when access or the worker changes. The worker resolves names and opens connections. Preserve device loopback for ordinary preview servers and exclude Clowdy's privileged service listeners.

Use the existing TLS-protected relay transport. Browser HTTPS and secure WebSockets retain site TLS across the tunnel. The relay is in the trust boundary for plaintext HTTP and connection metadata. Use existing browser and worker policy rather than a public or OS-wide proxy. Verify with disposable relay and worker instances, including an older worker, more than a page's worth of simultaneous connections, slow consumers, unauthorized access and revocation. Coordinate shared relay files with the [hosted stream](hosted-browser-plan.md).

## CLO-1012 — Use it in Browser

Depends on CLO-1011 and CLO-1008. Use the same Browser lifecycle, device-scoped profile and proxy setup for Cloud and SSH. The route connector is the transport-specific part. Reuse the existing browser error state if a route is lost and keep the affected tab scoped to its device. Verify navigation, input, public egress, device localhost, tab retention, and switching across Cloud, SSH and local worktrees. If the shell, Cloud or worker lacks the advertised capability, use the available hosted browser for a new session. CLO-936 tracks [agent access on stock Electron](clo-936-plan.md) with the accepted WebRTC DNS limitation.

For a new native route, prefer verified SSH when it is available and use Cloud for an eligible enrollment otherwise. Losing an active route retains its tab address and error for the same verified device identity. Remounting Browser or changing worktrees must not silently reopen those pages, even if Cloud is already available. An explicit Reload or a new navigation may use the currently eligible route. This is a new isolated profile after route loss, so page forms and sign-in state from the closed profile are unavailable.

Opening a fresh route in one worktree leaves held tabs in the other worktrees in their current state until an explicit page action there. Hold a tab's address and error through a worker capability downgrade for the same verified account and device. A new route can use Cloud after refused SSH verification only if the current connection and enrolled account and device still qualify for Cloud. Revoking access blocks or ends the route.
