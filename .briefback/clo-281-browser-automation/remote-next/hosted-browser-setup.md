# Install the browser from the Browser panel

**Feature:** CLO-994, following CLO-992 and CLO-993. On the first attempted navigation on a device without a browser engine, give the owner an Install action in the existing Browser panel. Reuse the installer terminal dialog from Providers and Git. After a successful install, open the requested page on the same device.

**Decision:** Install starts only after the user presses the button. There is no download at daemon startup or on navigation. Reuse an installed Chrome or Chromium when available and retain the explicit `CLOWDY_HOSTED_BROWSER` override. Keep the existing browser sandbox. No native Desktop egress or remote agent browser actions are part of this work.

**Evidence:** The disposable daemon and Cloud relay both returned the same 503 for a missing runtime at 83c1ebfb3 (one focused probe passed). The screenshot's update message is a separate unsupported-operation refusal from the workspace path. Give older paths their existing update guidance. Google's stable APT repository lists native arm64 and amd64 builds. The arm64 stable index reported `google-chrome-stable` 159.0.8154.112-1. Use signed package metadata and the product package for Ubuntu where Chromium in the distribution is a Snap launcher. Debian can use its maintained `chromium-headless-shell` package. [Linux repository signing keys](https://www.google.com/linuxrepositories/) · [Debian package](https://packages.debian.org/trixie/chromium-headless-shell) · [Ubuntu sandbox behavior](https://documentation.ubuntu.com/release-notes/24.04/).

## Shared contract

- Browser navigation still uses the existing `POST /v1/projects/:id/browser-preview`. A Linux device with no installed engine returns 503 with `error.details.reason = "browser_not_installed"`. Other refusals retain distinct reasons or messages.
- `GET /v1/browser-preview/setup` reads the selected device's setup. `POST /v1/browser-preview/setup` starts an install and returns the current setup without waiting. Both are owner-only, machine-scoped workspace operations. The POST takes no input and chooses the program on the device.
- Both return `HostedBrowserSetup`: `{ installed: boolean; canInstall: boolean; maintenance?: AgentMaintenance }`. `installed` reflects what can be selected after discovery. `canInstall` reflects a supported install path. The maintenance terminal and failure output come from the existing daemon operation runner. Desktop and Web call these through the bound transport as `getHostedBrowserSetup(signal?)` and `installHostedBrowser(signal?)`.

## CLO-996 — Device discovery and install

- [x] Discover installed engines and expose an owner-only install using the terminal runner. Fence duplicate installs and stop owned jobs on daemon shutdown.
- [x] Verify installation, discovery and failure on disposable Ubuntu 24.04 arm64. Cover Debian's package selection and the unauthorized user case with focused checks. Run the engine with the same sandboxed flags as preview. Keep system privileges limited to the package installation the user requests.

## CLO-995 — Browser overlay and terminal

- [x] On a missing-engine response, use the existing panel empty-state and Install action. Reuse the Providers and Git terminal dialog for progress, and keep errors displayed for a retry. Confirm the request and the terminal use the selected transport. Retry the original address on successful install only while its viewer is current.
- [x] Exercise ready, missing, installing, failed, old backend and device switch. Visually inspect the existing Browser panel and install dialog in an isolated Electron window.

## Integrated verification

On disposable Ubuntu 24.04 arm64 with no installed engine, an enrolled device returned `browser_not_installed` through Cloud. The owner started setup over the same connection and received terminal output through the relay. The device installed authenticated Google Chrome 159.0.8154.112-1. After setup finished, the original address on the device's loopback returned a JPEG preview. The Chromium child had two seccomp filters and zero effective capabilities. The container used a test-only policy that permits Chromium's namespaces. The default Docker namespace policy separately produced the sandbox startup error.

The relay tests reject setup reads and starts by collaborators. Browser panel tests cover the automatic retry and device switching. The Electron visual fixture covered the missing-browser prompt and terminal in the existing panel. A Debian device with the distribution's Chromium already installed also opened a preview through Cloud. The package installation through Clowdy was exercised on Ubuntu arm64. Verification used disposable devices and a disposable relay.
