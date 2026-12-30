# Native Desktop browser on a remote device

**Feature:** CLO-544. In the existing Browser tab, the selected worktree determines the device that makes network requests. The person and agent use the same native view. The site sees the selected device's egress, and `localhost` means loopback on that device.

**Decisions**

- Select the device from the existing worktree binding. Keep the existing Browser panel, toolbar, and settings. Use the existing page error state if the device's route is unavailable.
- On macOS, prefer native Desktop for manual browsing when the selected enrolled device has a verified SSH route. Use the same authenticated connection for the daemon and browser traffic. Preserve existing SSH aliases, jumps, and authentication choices. Cloud enrollment and direct SSH can coexist, with no change in runtime for a verified SSH-backed worktree. [CLO-1009](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/cloud-browser-plan.md) enables native browsing for Cloud-only devices. The web client uses the hosted preview.
- Keep a separate profile per verified device. On route loss or revocation, reject new connections and close active streams. A profile for one device must never carry traffic for another device or use Desktop networking as a fallback.
- The user accepted the Orca-equivalent WebRTC limitation for manual browsing and later extended that decision to browser-scoped agent actions on stock Electron. Apply Chromium's non-proxied UDP restriction before navigation and preserve the existing DNS-prefetch protection. The DNS check still records a Desktop WebRTC TCP lookup attempt. Full session containment remains separate work under CLO-982.
- Support native Desktop rendering with remote network egress and a device-hosted browser for the web. Prioritize small verified native slices. Keep the existing Browser panel in both clients. Browser-scoped agent commands can address the tab through its controller. System-level computer use can only operate the display of the machine that runs it.
- Use one native Browser lifecycle and renderer surface for SSH and Cloud. Transport selection supplies a verified route to the same proxy and profile setup. Keep a live tab bound to its original device and route identity during availability changes. Gate new paths on existing shell and device capability mechanisms so mixed versions can use the paths they advertise.

## 1. Prove both forwards on one SSH connection

**Task:** CLO-934. **Depends on:** CLO-932.

The current SSH connection resolves the host in `apps/desktop/src/main/remote/connection.ts` and starts `ManagedSshTunnel` in `apps/desktop/src/main/remote/tunnel.ts`. The worktree proxy in `apps/desktop/src/main/backends/service.ts` associates a locally enrolled SSH daemon with its backend machine ID. Those bindings do not yet contain a browser route. The previous fixture launched a browser-only SSH process that had no daemon forward and reached it via an unprotected local TCP port.

- [x] Verify both a fixed daemon-port forward and a private SOCKS forward on one foreground OpenSSH connection. Confirm the route survives edits to the alias file and fails on disconnect while a second device stays connected.
- [x] Save the result, including the distinction between running a native query on the fixture and using the actual product device selection.

**Verify:** `clowdy with-lock tests -- bash .briefback/clo-281-browser-automation/research/native-ssh-fixture/run.sh`. The fixture maps the fixed daemon-port forward to a marker server; it does not run Clowdy's daemon. See [fixture and results](../research/native-ssh-prototype.md).

## 2. Use that device's route in native tabs

**Task:** CLO-935. **Depends on:** CLO-934.

- [x] Authenticate the browser-facing proxy and revoke its pending and open streams while retaining its port. CLO-973 covers the HTTP proxy and its connection to the SSH carrier's private Unix SOCKS socket. The existing fixture exercises it under `BrowserViews`.
- [x] Suppress speculative DNS before Desktop starts Chromium renderers. Per-view settings did not reach a fresh child renderer. CLO-979 (`647f1cb53`) verifies that the process-level setting covers the routed page, its cross-site frame, and the child tab while ordinary Desktop DNS remains active.
- [x] CLO-981 (`f7501adc0`) binds the proxy to one adopted `RemoteConnection`. A foreground OpenSSH process carries the normal daemon port forward, a private daemon probe socket, and a private browser SOCKS socket. The daemon check through the private socket precedes opening the proxy. [Carrier verification](../research/native-ssh-prototype.md#authentication-and-lifetime-of-the-ssh-carrier).
- [x] Prepare an idle Electron profile with the confirmed fixed proxy for HTTP, HTTPS, WebSocket, and secure WebSocket. Scope proxy login credentials to that profile and revoke them with the route. The native fixture calls the main-process setup before it constructs the views. [Profile verification](../research/native-ssh-prototype.md#route-setup-before-browser-views).
- [x] Verify how a worker behaves after the profile's proxy authentication cache is cleared. The challenge from the worker fails closed, and a main-process request bound to the same session restores access. Validate this on any runtime candidate before relying on it for profile startup or reconnect. [Worker authentication check](../research/native-ssh-prototype.md#worker-proxy-authentication-after-a-cache-reset).
- [x] CLO-1007 exposes a main-only SSH proxy for an authorized enrolled workspace. `BackendService` resolves the saved SSH enrollment, verifies the selected device on each adopted carrier and revokes the proxy on loss, sign-out or a locally observed enrollment change. The proxy address and credentials stay in main. Review corrections cover cancelling during backend verification, stale bindings and preserving the published local port if a host needs an ordinary SSH tunnel.
- [x] CLO-1008 wires the existing Browser panel to that route. It derives the selection from the selected worktree and keeps tabs alive when the panel is hidden or a different worktree is selected. A separate browser profile scopes navigation, popups, permissions, and links. Local file access and agent commands are disabled in the routed session.
- [x] Showing Browser after route loss leaves the affected tabs on their error, even when a route becomes available. It preserves addresses for the same enrolled device and account. The next explicit navigation or reload reopens a route. A real window run verified project scope for a Space linked only on the device and kept the page active when the user canceled closing the window.
- [x] CLO-1019 passed two disposable runs with actual enrolled daemons, the collaboration backend and the SSH carrier. `BackendService.openBrowserRoute` rejected mismatched and unauthorized devices. Removing the machine closed current traffic at the next authorization check. [Integration evidence](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/native-ssh-enrolled-integration.md).
- [x] Verify HTTP(S) and WebSocket traffic stays on the selected macOS route for pages, workers, localhost, reconnect and retired proxy ports. The local Browser is independent, and switching devices does not repurpose a tab or profile. The enrolled-device window run and the relay-only and legacy selection checks cover Browser visibility, explicit reload and tab controls. Windows is outside this activation and requires equivalent checks before native routing is enabled there.

**Verify:** Focused main-process and panel selection tests, then a disposable Electron/SSH fixture that opens the existing Browser tab through the actual main-process binding. Use a controlled egress endpoint and measure relevant TCP, UDP and DNS activity outside the profile as well as the successful tunneled requests.

CLO-1007's disposable Electron/SSH fixture passed 17 checks on macOS 27.3 arm64 and Electron 45.2.1 with speculative DNS measurement. It covered host-key refusal, switching and retaining the reserved port after revocation. This fixture used a stand-in daemon. CLO-1019 separately verified the enrolled daemon and backend path. The browser carrier currently uses separate SSH logins for discovery and forwarding, which can require two confirmations for a touch key, or three on fallback. A device re-enrolled during an outage may need pairing again before the browser route becomes available.

CLO-935 acceptance at `b077cc00c` reused the enrolled SSH evidence from CLO-1019, the visible Desktop window checks from CLO-1008 (`b6a9c883a`) and the Cloud route selection checks from CLO-1012 (`7f0190a37`). Desktop main now wires both the SSH browser carrier and the authorized route provider. The SSH fixture with speculative DNS observation passed 17 checks in a fresh two-peer setup. The hidden Electron device window passed 10 checks, including retired sessions and isolated reload. The focused Desktop route and profile suites passed 141 tests and the Browser panel suites passed 100 on that revision. The fixtures used macOS 27.3 arm64, Electron 45.2.1 and disposable network listeners. The earlier visible-window evidence covers device-only Spaces and canceling a window close. This acceptance covers the manual macOS route and the previously accepted WebRTC DNS limit. Windows and deployed WAN relays were outside the checks.

**Remaining isolation work:** Chromium still attempts Desktop DNS for WebRTC over TCP with its non-proxied UDP policy, including on [Orca's pinned Electron 45.8.2 runtime](../research/native-ssh-prototype.md#orcas-current-electron-version). CLO-982 tracks stricter network checks independently. The [stock Electron agent plan](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-936-plan.md) records the accepted limitation and the controller checks.

## 3. Admit remote agent actions

**Task:** CLO-936. **Depends on:** CLO-935 and CLO-1020. Follow the [controller and integration stages](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-936-plan.md) and the [shared agent control plan](agent-browser-plan.md).

- [ ] Bind `BrowserControl` and the daemon's browser action broker to the verified connection generation, run, and tab. Preserve existing local control behavior and reuse the existing takeover controls. Verify each route and controller separately before allowing agent actions on it.
- [ ] Verify hidden-panel operation through the real daemon, user takeover while input is outstanding, and revocation on disconnect or worktree change. Old commands and completions cannot update a replacement session.

**Verify:** Focused desktop and daemon browser suites and a disposable two-device end-to-end run through the real control socket.

## 4. Prove a device-hosted browser for the web

**Task:** CLO-980. This experiment can run independently of native routing.

- [x] In a disposable Linux device with no display, navigate Chromium to its own `localhost`, capture and acknowledge a tab frame, and send input to the same tab. Reattach a viewer and confirm it sees the updated page.
- [x] [Record the proof](../research/remote-browser-runtime.md#headless-linux-fixture). The server owns the runtime and the tab. The [device-hosted preview plan](hosted-browser-plan.md) records the completed runtime and Browser panel integration in CLO-992 and CLO-993.
