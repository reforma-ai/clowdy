# CLO-1034 Cloud Browser proof in stock Electron

The disposable relay enrolls a real daemon and approves a fixture Desktop credential. The ordinary chat launch and `computer_js` go through the production relay, grant capture and broker. A stock Electron process runs the routed BrowserViews, Desktop controller, real Cloud client and native browser egress through the Cloud multiplexer. The fixture supplies the current panel context and enrolled connection to the Desktop controller. It does not start the installed Clowdy app or use its data.

## Results

The saved fixture passed all four cases with 42 assertions.

- URL open reached the loopback site through the worker and returned its visible text from the Electron tab.
- Selected-tab attach read content placed in the existing tab before the agent started, proving attachment retained the page instance and its state. The [inspected capture](attach.png) shows that page in Electron during the attached turn.
- The controller disconnect and authenticated relay credential revocation each invalidated the execution. The next browser tool call failed in that same turn.
- A selected-tab run requested handoff and returned the existing handoff acknowledgement.

The final product snapshot is `efd5fef1a`, including the tunnel multiplexer at `e7add5cc6`, with four Desktop files supplied by CLO-1033 and CLO-1040. Their exact hashes are in `desktop-source.sha256`. The real worker and Electron profiles were temporary. The test uses a script engine and a fixture approval callback that accepts only the test site's origin. It does not cover the complete Desktop window and IPC wiring, a chat launched over direct SSH, a real WAN, or Windows.

## Repeat on an isolated checkout

Use the commit and the Desktop overlay from the manifest, with workspace dependencies, generated i18n, and the matching Electron binary available. Copy `clo1034-electron.local.test.ts` to `apps/daemon/test/` and `clo1034-cloud-main.local.cjs` to `apps/desktop/scripts/` in the isolated checkout. Run `bun test test/clo1034-electron.local.test.ts --timeout 40000` from `apps/daemon` on macOS. The fixture pairs its own worker and binds loopback servers on available ports.
