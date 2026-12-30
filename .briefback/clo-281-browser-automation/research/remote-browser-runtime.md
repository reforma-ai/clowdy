# Browser placement for remote worktrees and the web client

Source snapshot: 2026-12-25, Clowdy `8856817d1ba3b3ab9e391db0cf28ca4454f9b1d6`. Related work: CLO-544 under CLO-281. Scope: where an agent browser runs, how a user sees and controls it, and what to verify before choosing an implementation.

## Selected Desktop behavior (2026-12-25)

The user chose native rendering with the network routed through the remote machine as the default where Clowdy Desktop can host the tab. The visible tab and agent actions use Electron. HTTP(S), WebSocket, DNS and `localhost` use the selected remote environment. Sites see its network's public egress IP. Use separate browser storage for the remote environment and bind traffic to the authorized connection, including after reconnect. The first check is the native route prototype in CLO-932. See the [handoff](../handoff.md) and [prior proxy investigation](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/index.md) for the validation scope and known gaps.

The remainder records the earlier host-owned browser proposal. It is still relevant to web-only access and browser runs without a live Desktop client. It is deferred from the first prototype.

## Host-owned browser option

Run the managed browser with the workspace daemon that executes the agent. If the workspace runs in a container or another network namespace, the browser should run in that environment or explicitly share the dev server's network. That gives `localhost`, private DNS and browser requests the same meaning for the agent and for a viewer. A worktree is a directory. Worktrees on the same machine still share its loopback and need distinct dev server ports unless their networks are isolated.

Keep the current native Electron surface for local desktop work. For a remote worktree, let the daemon start and supervise a dedicated headless Chromium runtime on demand. Linux needs no desktop session. Desktop and web clients can show the same host-owned tab using frames and send user input back to it. A web client connected to a macOS or Windows worker needs a browser runtime on that worker too. If Electron remains a prerequisite there, report that capability and its lifetime explicitly. A plain browser is the viewer for the selected machine; there is no implicit fallback to a browser on the viewer's machine.

## What Clowdy has today

| Area | Current path |
| --- | --- |
| Agent actions | `apps/daemon/src/runs/browser-tools.ts` creates `BrowserRepl` with run and chat identity, site approvals and action artifacts. `apps/daemon/src/browser/broker.ts` tracks browser leases and dispatches actions to a connected controller. |
| Native controller | `apps/desktop/src/main/index.ts:993` connects `BrowserControl` only to the local daemon and dispatches actions to `BrowserAgent` and `BrowserViews`. The persistent browser session and Chromium views live in Electron. The background host can keep them running with the panel hidden, within the desktop app's lifetime. `apps/desktop/src/main/browser/browserControl.ts:204` explicitly rejects browser actions on a connection marked remote. |
| Direct SSH | Desktop reaches a Linux daemon through its SSH connection in `apps/desktop/src/main/remote/connection.ts`. This forwards the daemon API. Linux does not gain a managed browser and ordinary Electron localhost still refers to the desktop. The earlier desktop proxy prototype in [CLO-544 research](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/index.md) remained unmerged. |
| Enrolled machines | `apps/daemon/src/backend/workspace/tunnel.ts` and `apps/daemon/src/backend/worker/tunnel.ts` route negotiated operations with machine and actor checks, revocation and bounded streams. These are seams for a browser viewer capability. Browser control is currently excluded. The earlier restricted HTTP dev server preview was [removed](https://github.com/reforma-ai/clowdy/blob/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/enrolled-machine-parity/plan.md) and does not provide an existing viewer route. |
| Web shell | `packages/app/src/stores/RootStore.ts:1204` forces Browser settings off in cloud-only mode. `packages/app/src/bridge/browser.ts` and `packages/app/src/features/servers/serverActions.ts` describe and use a desktop bridge. The shared Browser UI can be adapted to a host capability, with separate native and streamed page surfaces. |
| Runtime packaging | `apps/daemon/server/README.md` documents Ubuntu and Debian on x64 and arm64. The current Linux package includes Bun and ripgrep and has no managed Chromium runtime. Chromium version, native dependencies, fonts, sandbox setup, updates and process cleanup need their own support checks. |

The agent tool is installed for a chat even when its daemon has no controller. The browser operation fails at the broker when no controller is connected. A web chat routed to a Mac or Windows machine with an initialized Clowdy Desktop browser on that machine can therefore have a local controller on the execution host. The web client itself still has no tab viewer. See `apps/daemon/src/runs/tools.ts:183`, `apps/daemon/src/browser/broker.ts:338` and `apps/desktop/src/main/index.ts:932`. This is an inference from source wiring.

## Orca reference

Source snapshot: Orca main at `ca1d259f3eed164b35690ec631a79cc3f8426871`, accessed 2026-12-25.

- Local and SSH workspaces use Electron webviews. In SSH workspaces, a setting chooses whether network traffic and DNS go through SSH. A paired server opened in Orca Desktop also defaults to a local renderer with remote network egress. The separate **Server (streamed)** preference places newly opened tabs on the server, with its own session state. A placement change reopens a page rather than migrating a live tab. [Orca browser overview](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/docs/site/content/docs/browser/overview.mdx#L43-L53)
- On Electron `orca serve`, hidden offscreen `BrowserWindow` instances host the tabs. On Linux the implementation needs an X display and can start Xvfb. The server-only distribution documented in the repository has no browser panes. The streaming pattern does not depend on Xvfb itself, but Orca's choice of Electron as the renderer does. [Offscreen backend](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/main/browser/backends/offscreen-browser-backend.ts#L31-L48), [server distribution caveat](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/docs/site/content/docs/remote-servers.mdx#L218-L220)
- Electron's debugger calls Chrome DevTools Protocol `Page.startScreencast` for one tab. Orca's RPC sends compressed image frames as binary messages on a WebSocket, with metadata and frame acknowledgements. Its desktop viewer requests JPEG, negotiates binary control and frame credit, and keeps slow consumers from accumulating stale frames. This path uses tab images rather than a video codec or screen sharing. [CDP capture](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/main/browser/cdp/screencast/browser-screencast-lane.ts#L72-L94), [client subscription](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/renderer/src/components/browser-pane/stream-remote/remote-browser-screencast-subscription.ts#L98-L154)
- The paired web client requests server placement for new pages. The shared viewer paints the frames into an image element and sends pointer and keyboard actions to the hosting runtime. Web omits desktop-only file picker, print and download-copy integrations. Mobile uses the same screencast RPC. The server refuses this stream for pages hosted on another viewing client, where it does not own the renderer. [Web placement](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts#L213-L221), [viewer input](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/renderer/src/components/browser-pane/stream-remote/remote-browser-page-viewport.tsx#L213-L238), [mobile subscription](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/mobile/src/browser/screencast/use-mobile-browser-stream.ts#L226-L288), [server admission](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/main/runtime/browser/screencast/browser-screencasts.ts#L88-L111)
- Orca's optional external Chromium provider explicitly returns an unsupported error for screencast. The Orca example establishes a concrete streaming design using Electron. Clowdy's proposed standalone headless Chromium path needs its own proof of rendering, capture and input. [External Chromium provider](https://github.com/stablyai/orca/blob/ca1d259f3eed164b35690ec631a79cc3f8426871/src/main/orcad/browser-providers/chromium/external-chromium-browser-process.ts#L153-L157)

## Session and transport boundaries

### Orca native route follow-up

Source snapshot `2f2fd436bb3991a0df2024861df746e3a473b337`, using Electron 45.8.2. The own-computer route prepares a fixed SOCKS proxy in the tab's partition, removes Chromium's loopback bypass, closes existing connections, and checks the resolved proxy for both loopback and a public-style URL before admitting the guest. A teammate route deliberately sends only loopback through the remote machine. Clowdy needs the own-computer routing contract for the selected device. [Session preparation](https://github.com/stablyai/orca/blob/2f2fd436bb3991a0df2024861df746e3a473b337/src/main/browser/routing/sessions/browser-route-session-policy.ts#L42-L76).

The SSH route retires on carrier exit. Orca's browser-facing SOCKS listener checks the local client's operating-system account because Chromium does not offer SOCKS authentication. Clowdy's fixture uses authenticated HTTP proxying to a private SSH SOCKS socket. The lifecycle and readiness checks transfer without adopting another process's account-based authorization. [SSH route](https://github.com/stablyai/orca/blob/2f2fd436bb3991a0df2024861df746e3a473b337/src/main/browser/network/execution-routes/ssh-browser-network-execution-route.ts#L190-L244), [SOCKS client admission](https://github.com/stablyai/orca/blob/2f2fd436bb3991a0df2024861df746e3a473b337/src/main/browser/network/tunnels/remote-browser-socks-client-owner.ts#L30-L80).

Orca applies the same renderer-local DNS prefetch setting verified in the Clowdy fixture to isolated plugins and document previews. Its ordinary route guests use `disable_non_proxied_udp`. Source review found no separate guarantee for TCP TURN DNS in those guests. [Isolated frame design](https://github.com/stablyai/orca/blob/2f2fd436bb3991a0df2024861df746e3a473b337/docs/reference/plugin-isolated-frames.md#L24-L43), [Guest setup](https://github.com/stablyai/orca/blob/2f2fd436bb3991a0df2024861df746e3a473b337/src/main/window/security/browser-webview-host-policy.ts#L218-L273), [WebRTC policy](https://github.com/stablyai/orca/blob/2f2fd436bb3991a0df2024861df746e3a473b337/src/main/browser/network/egress/browser-route-webrtc-policy.ts#L7-L20).

The Clowdy SSH fixture also ran with the checksum-verified official Electron 45.8.2 macOS arm64 binary that matches Orca's pin (Chromium 156.0.8078.159). With fixed SOCKS, `<-loopback>`, and `disable_non_proxied_udp`, TCP TURN still attempted Desktop DNS and the check exited 1. The direct controls fired and the proxied STUN check was quiet. The renderer-local setting still suppressed the tested speculative DNS hints. The newer build also terminated the renderer in the `Connection-Allowlist` experiment with a service-worker-generated frame. These are measurements of Electron with matching route settings in the Clowdy fixture. Orca itself was not run. [Electron release](https://releases.electronjs.org/release/v45.8.2).

### Clowdy session and transport

- The workspace daemon owns the tab, profile, emulation viewport and lifecycle. Reuse the existing browser action contract, site approval, run and chat attribution and screenshot artifacts where applicable. The broker currently connects one controller and tears down old leases on replacement, so select the native or managed controller deliberately instead of registering two competing sockets. Report actual runtime capabilities. Closing a client, changing Space or losing the viewer connection should stop delivery of live frames while the run and tab continue. Requests that need site approval can wait for a user. Idle expiry and daemon restart recovery are separate from viewer reconnect.
- Scale the tab to the panel and map input against the actual displayed frame and viewport generation. A viewer opening, resizing or taking over should preserve the active emulation viewport. Keep navigation metadata and actions separate from frames. Takeover needs a server-side control decision that fences queued agent input and acknowledges which tab the user controls.
- Evaluate Chromium's CDP `Page.startScreencast` and `Input` commands inside the host runtime. A bounded binary frame stream over authenticated WebSocket can test interactive viewing. Send frames only for subscribed tabs, keep the latest frame for slow viewers and separate the frame budget from terminal and chat traffic. Check keyboard input, IME, scrolling and aspect ratio across reconnect. Evaluate WebRTC if measurements of frame rate, bandwidth or latency justify an additional transport.
- Keep CDP and browser profile data on the host. Reuse current workspace authorization and peer revocation, with new finite operations scoped to the authorized chat, place, machine and browser session. Use the enrolled machine route for web and desktop through the backend. A desktop connection to a non-enrolled SSH machine needs a secure viewer route over SSH. The web client can reach it once the machine is enrolled or another authenticated gateway exists.
- Start with a dedicated browser profile and no automatic import of the client's credentials. Decide who owns persistent remote logins before allowing shared Spaces to use them. A browser context separates cookies and storage. OS and network isolation require additional boundaries. Use the Chromium sandbox and constrain the runtime and its network for shared or untrusted workloads. Design which remote loopback and private services an authorized browser can reach, with control-plane services excluded. Define file upload, downloads, clipboard and native dialogs before exposing them to viewers.

## Alternatives

| Approach | Good fit | Main limitation |
| --- | --- | --- |
| Host-owned Chromium, tab frames and input | Agent browsing from Linux and interactive observation from both clients. A live view can attach to the tab the agent already opened. | Browser runtime distribution and media delivery are new work. Browser and viewport behavior must be measured on supported environments. |
| Forward a dev port and open it in the user's browser | Manual preview of a known development server. Existing SSH and protected preview patterns cover parts of this. | The viewer has its own tab, profile and network. It cannot join the agent's authenticated session. A plain iframe has additional embedding and cross-origin control restrictions. |
| Keep Electron on the client and proxy site traffic | Reuses the native desktop UI. | Requires a live desktop, separate session storage and verified network containment. Earlier Clowdy research found containment and peer-binding gaps. A standalone web viewer still needs a host runtime. |
| Virtual display with headed Chromium and VNC/noVNC | Fallback if a critical workflow needs native browser UI or behavior unavailable in headless mode. | Extra display processes and display-level streaming/input. A per-session virtual desktop would be needed to bound what it captures. |

## Verification for a host-owned browser and streamed viewer

1. Use a disposable Linux worker without a display and a worktree dev server listening only on its loopback. Serve a different marker on the viewing computer at the same port. From an agent run, navigate, fill a form, take a screenshot and verify the remote marker in the result. Check supported Chromium builds on x64 and arm64 with the sandbox enabled.
2. Attach a desktop or web viewer after the agent opens a tab. Verify the same form state and emulation viewport. Close both clients, let the agent mutate the page, and reconnect to the same session. Confirm viewer disconnect stops frame work and a slow frame consumer leaves chat and terminal responsive. Measure CPU, memory, bandwidth and input-to-frame latency before deciding on WebRTC.
3. Take over and verify new and queued agent input is fenced. Revoke access or switch to another machine or chat and verify frames and input stop under the old authorization, including in-flight work. Verify separate profiles, no client credential import, no public debug endpoint, and cleanup after tab, workspace and worker shutdown. Test real SSH and real enrolled routes before claiming both work.

Open decisions: the first supported hosts and dependencies, the default lifetime and owner of authenticated browser profiles, expected behavior for local runs viewed from the web, and which collaboration actions to support in the first viewer. CDP alone versus Playwright for launch and automated actions is a spike decision. Pick from measured compatibility and operational cost, including which runtime can be shipped with the daemon.

## Headless Linux fixture

CLO-980 ran Chromium Headless Shell `156.0.8078.159-1~deb12u1` with CDP 1.3 in disposable Debian 12 on arm64. The container had no display or external network. Chromium ran as an unprivileged user with its namespace sandbox. Linux reported zero effective capabilities, `NoNewPrivs=1`, and an extra seccomp filter on the renderer relative to the test process.

The browser loaded Linux `localhost`. The client acknowledged an 800×600 PNG, sent a trusted coordinate click, and disconnected. A fresh CDP connection attached to the same target with its updated state and acknowledged the updated frame. The local server observed one navigation. One passing run received a stale frame on reattach before the fresh frame, so frame acknowledgement and reattachment do not by themselves guarantee that the first image represents current state.

To reproduce from the repository root, use the [fixture sources](https://github.com/reforma-ai/clowdy/tree/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/headless-web-fixture). The Debian package must still be available at the version in the Dockerfile. The test-only seccomp profile is the official Playwright `v1.58.2` profile. The test enables Chromium's namespace sandbox in the container and only binds CDP to its isolated loopback. [Playwright seccomp profile](https://github.com/microsoft/playwright/blob/v1.58.2/utils/docker/seccomp_profile.json).

```sh
set -e
fixture="$PWD/.briefback/clo-281-browser-automation/research/headless-web-fixture"
scratch="$(mktemp -d)"
curl --fail --location --output "$scratch/playwright-seccomp.json" \
  https://raw.githubusercontent.com/microsoft/playwright/v1.58.2/utils/docker/seccomp_profile.json
(cd "$scratch" && printf '%s  %s\n' cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849 playwright-seccomp.json | shasum -a 256 -c)
docker build --tag clowdy-headless-browser-probe "$fixture"
docker run --pull never --rm --init --network none --cap-drop ALL --cap-add SYS_CHROOT \
  --security-opt no-new-privileges --security-opt "seccomp=$scratch/playwright-seccomp.json" \
  --shm-size 128m --mount "type=bind,src=$fixture/probe.mjs,dst=/probe.mjs,readonly" \
  clowdy-headless-browser-probe node /probe.mjs --user-namespace-sandbox
```

The fixture speaks CDP on loopback and has no Clowdy server or viewer. It checks one page, frame, click, and reattachment. Authorization, packaging on supported devices, keyboard and IME, accessibility, multi-client input ownership, audio, frame flow control, latency, and the web panel remain unverified.

## Primary sources

Accessed 2026-12-25.

- [Chrome Headless mode](https://developer.chrome.com/docs/automation-and-testing/headless) and [Playwright browser binaries](https://playwright.dev/docs/browsers) distinguish full Chromium in headless mode from the separate headless shell.
- [Chrome DevTools Protocol Page domain](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-startScreencast) and [Input domain](https://chromedevtools.github.io/devtools-protocol/tot/Input/) document tab frames, acknowledgement and browser input. Screencast is experimental and needs exercise against the pinned Chromium build.
- [Playwright installation requirements](https://playwright.dev/docs/intro#system-requirements), [browser contexts](https://playwright.dev/docs/browser-contexts) and [Docker guidance](https://playwright.dev/docs/docker) cover Linux support, profile isolation and sandbox prerequisites. A Playwright server grants broad control to callers with access, so keep it private if used.
- [Remote SSH port forwarding](https://code.visualstudio.com/docs/remote/ssh#_forwarding-a-port-creating-ssh-tunnel), [CSP frame ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) and [noVNC](https://novnc.com/) describe manual preview, embedding restrictions and the virtual desktop alternative.

Coverage: repository and public documentation review. No Linux Chromium launch, live viewer, relay performance measurement, sandbox validation, or existing Clowdy behavior beyond source review was tested in this investigation.
