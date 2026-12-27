# Native Desktop browser on a remote device

**Feature:** CLO-544. In the existing Browser tab, the selected worktree determines the device that makes network requests. The person and agent use the same native view. The site sees the selected device's egress, and `localhost` means loopback on that device.

**Decisions**

- Select the device from the existing worktree binding. Keep the existing Browser panel, toolbar, and settings. Use the existing page error state if the device's route is unavailable.
- Start with the SSH-backed path. Desktop renders the page. Use the same authenticated connection for reaching the selected daemon and forwarding browser traffic. Preserve the user's existing SSH aliases, jumps, and authentication choices.
- Keep a separate profile per verified device. On route loss or revocation, reject new connections and close active streams. A profile for one device must never carry traffic for another device or use Desktop networking as a fallback.
- The parts of CLO-544 for agent admission and takeover depend on real browser containment. Devices reached only through the backend relay and the standalone web viewer need their own transport design and coverage.
- Support native Desktop rendering with remote network egress and a device-hosted browser for the web. Prioritize small verified native slices. Keep the existing Browser panel in both clients. Browser-scoped agent commands can address the tab through its controller. System-level computer use can only operate the display of the machine that runs it.

## 1. Prove both forwards on one SSH connection

**Task:** CLO-934. **Depends on:** CLO-932.

The current SSH connection resolves the host in `apps/desktop/src/main/remote/connection.ts` and starts `ManagedSshTunnel` in `apps/desktop/src/main/remote/tunnel.ts`. The worktree proxy in `apps/desktop/src/main/backends/service.ts` associates a locally enrolled SSH daemon with its backend machine ID. Those bindings do not yet contain a browser route. The previous fixture launched a browser-only SSH process that had no daemon forward and reached it via an unprotected local TCP port.

- [x] Verify both a fixed daemon-port forward and a private SOCKS forward on one foreground OpenSSH connection. Confirm the route survives edits to the alias file and fails on disconnect while a second device stays connected.
- [x] Save the result, including the distinction between running a native query on the fixture and using the actual product device selection.

**Verify:** `clowdy with-lock tests -- bash .briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh`. The fixture maps the fixed daemon-port forward to a marker server; it does not run Clowdy's daemon. See [fixture and results](../research/native-ssh-prototype.md).

## 2. Use that device's route in native tabs

**Task:** CLO-935. **Depends on:** CLO-934 and the CLO-982 release gate.

- [x] Authenticate the browser-facing proxy and revoke its pending and open streams while retaining its port. CLO-973 covers the HTTP proxy and its connection to the SSH carrier's private Unix SOCKS socket. The existing fixture exercises it under `BrowserViews`.
- [x] Suppress speculative DNS before Desktop starts Chromium renderers. Per-view settings did not reach a fresh child renderer. CLO-979 (`647f1cb53`) verifies that the process-level setting covers the routed page, its cross-site frame, and the child tab while ordinary Desktop DNS remains active.
- [x] CLO-981 (`f7501adc0`) binds the proxy to one adopted `RemoteConnection`. A foreground OpenSSH process carries the normal daemon port forward, a private daemon probe socket, and a private browser SOCKS socket. The daemon check through the private socket precedes opening the proxy. [Carrier verification](../research/native-ssh-prototype.md#authentication-and-lifetime-of-the-ssh-carrier).
- [x] Prepare an idle Electron profile with the confirmed fixed proxy for HTTP, HTTPS, WebSocket, and secure WebSocket. Scope proxy login credentials to that profile and revoke them with the route. The native fixture calls the main-process setup before it constructs the views. [Profile verification](../research/native-ssh-prototype.md#route-setup-before-browser-views).
- [x] Verify how a worker behaves after the profile's proxy authentication cache is cleared. The challenge from the worker fails closed, and a main-process request bound to the same session restores access. Validate this on any runtime candidate before relying on it for profile startup or reconnect. [Worker authentication check](../research/native-ssh-prototype.md#worker-proxy-authentication-after-a-cache-reset).
- [ ] CLO-982 checks network paths outside normal HTTP traffic. Keep the proxy and authorization in main even when the tab is active. [Network acceptance criteria and Electron 46 beta result](../research/native-ssh-prototype.md#webrtc-containment-on-electron-46-beta).
- [ ] Bind `BrowserViews` and restored tabs to the selected device on every entry point. The current app sends project selection through `packages/app/src/features/browser/BrowserLinks.tsx`. The side panel derives worktree routing with `panelPlaceTarget`. Resolve the saved SSH enrollment from the authorized `BackendService` workspace, and revalidate that device on each adopted carrier before reusing its profile. Use the existing Browser surface for readiness and errors. Scope permissions, data, and traffic to the selected isolated session.
- [ ] Check that Chromium can only use the selected route. Test page and worker requests, remote DNS, loopback, WebRTC, QUIC, disconnect with live connections, stale routes and advertised proxy port replacement. Check persisted cookies and switching the same project between two devices and Desktop. The unchanged Windows SSH path requires equivalent tests before a Windows browser route is enabled.

**Verify:** Focused main-process and panel selection tests, then a disposable Electron/SSH fixture that opens the existing Browser tab through the actual main-process binding. Use a controlled egress endpoint and measure relevant TCP, UDP and DNS activity outside the profile as well as the successful tunneled requests.

**Blocker:** Chromium still attempts Desktop DNS for WebRTC over TCP with its non-proxied UDP policy. A response policy blocked that traffic in ordinary documents. A check with a service worker in Electron 45.2.1 terminated its renderer. Electron 46 beta fixed the crash and still attempted Desktop DNS. [Orca's routed-guest policy on its pinned Electron 45.8.2 runtime](../research/native-ssh-prototype.md#orcas-current-electron-version) also failed the DNS check. The Electron embedder can replace the two WebRTC network interfaces when it registers a frame for a selected profile. Validating that option requires building and testing an Electron candidate. Establish isolation before exposing the route to a user or agent. See [Electron candidate](../research/native-ssh-prototype.md#candidate-electron-profile-boundary).

## 3. Admit remote agent actions

**Task:** CLO-936. **Depends on:** CLO-935.

- [ ] Bind `BrowserControl` and the daemon's browser action broker to the verified connection generation, run, and tab. Preserve existing local control behavior and reuse the existing takeover controls. Keep relay and unsupported routes outside the remote action policy.
- [ ] Verify hidden-panel operation through the real daemon, user takeover while input is outstanding, and revocation on disconnect or worktree change. Old commands and completions cannot update a replacement session.

**Verify:** Focused desktop and daemon browser suites and a disposable two-device end-to-end run through the real control socket.

## 4. Prove a device-hosted browser for the web

**Task:** CLO-980. This experiment can run independently of native routing.

- [x] In a disposable Linux device with no display, navigate Chromium to its own `localhost`, capture and acknowledge a tab frame, and send input to the same tab. Reattach a viewer and confirm it sees the updated page.
- [x] [Record the proof](../research/remote-browser-runtime.md#headless-linux-fixture). The server owns the runtime and the tab. The [device-hosted preview plan](hosted-browser-plan.md) records the completed runtime and Browser panel integration in CLO-992 and CLO-993.
