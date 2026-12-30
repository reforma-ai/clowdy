# Shared browser control for agents

**Feature:** CLO-544. Use the existing browser tool and one action implementation when the daemon and the browser live on the same device. A browser on a different device uses the same tool and action code through a controller tied to the connected Desktop.

## Current seams

- `apps/daemon/src/browser/repl.ts` and `apps/daemon/src/browser/broker.ts` already own the agent entry point, validated requests and results, per-run grants, and result delivery. The broker currently picks one connected Desktop.
- `apps/desktop/src/main/browser/browserAgent.ts` implements the actions in Electron. Tab attachment, view geometry, display input and handoff currently share a lease with browser command logic. Some of the logic operates on DevTools commands, and some uses Electron's `WebContents` input and capture methods.
- `apps/daemon/src/browser/hosted.ts` runs Chromium and supports the viewer's navigation and input through its debugging pipe. `hosted-stream.ts` and the relay deliver pictures to the viewer. The hosted viewer's HTTP and WebSocket controls do not yet implement the existing agent tool.

## Settled decisions

- Use a shared run grant, action dispatcher, and implementation of page operations for native Electron and hosted Chromium. Extract the portable portions of the existing executor in small slices. The host adapters supply tab attachment, DevTools commands and events, and host-specific input, viewport and capture primitives.
- The user and the agent act on the same tab, with the existing takeover behavior. The viewer's pixel delivery is independent of action execution and can detach while a run still has its hosted tab. Closing the tab or revoking its grant ends browser work.
- For a device-routed native tab, separate the browser action channel from the tab's network egress. The Desktop executes the same action against the specific routed tab. Verify its device proxy, and carry forward the accepted WebRTC TCP DNS limitation on stock Electron. Bind the grant to the enrolled device, client and route generation in addition to the run and tab.
- When the Desktop client disconnects or its grant is revoked, cancel pending browser work and stop delivering results from that attachment. Browser actions return unavailable and the run can continue with its other tools. Another attachment requires a fresh grant. A queued action must never be replayed or silently select a local tab or a hosted replacement. When Desktop is expected to go away, a run can start with a hosted tab on its own device.

## CLO-1020 — Shared executor on the daemon's device

Depends on CLO-1015 for a stable hosted tab and viewer lifecycle. Start by extracting a representative shared action path from the existing Electron executor. Connect both Electron and hosted Chromium to it through the same broker and tool. Preserve the native behaviors and affordances existing callers use. Keep streaming and native presentation outside action dispatch.

Working chat: `cht_01MAW43M0FBRNPKH7S036CAYS7`. Prove the first extraction with both host adapters before changing the live hosted browser integration. CLO-1017 owns the hosted capture file while it connects Auto sizing to the viewport.

First slice in `9500dd233`: the [shared observer and proof](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-report.md) passed in real Electron 45 and sandboxed Chromium 156. Desktop used its normal agent dispatcher. The hosted test exercised observation and input primitives through the debugging pipe with a fixture grant. Hosted agent admission through the production broker is the next slice, with Auto geometry outside that change.

The [next slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-continuation.md) is in `8443052b9`. `@clowdy/lib/browserObservation` is the shared implementation, and an explicit hosted grant uses the existing broker on the daemon. The coordinator reran 144 broker, hosted attachment and REPL tests. A test's event-cursor check had included an unrelated chat update while awaiting run setup. Check reply and approval separately and inspect both recorded events and history for the private result. Remaining work is the existing tool's adoption and context checks, manual takeover through the same viewer, and shared bounded input. The grant must resolve a specific authorized hosted tab, or refuse an ambiguous attachment.

The [hosted REPL slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-repl-report.md) now adopts an explicit hosted grant after the existing origin approval. A sandboxed Chromium check exercised reading the granted top-level document, reading after the viewer disconnected, and withholding a held result after manual takeover. Production selection and the remaining shared actions are still open.

The [shared input slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-input-report.md) moves key mapping and input acknowledgments into `@clowdy/lib/browserInput`. Desktop uses them through its existing input adapter. The new focused-document text and key primitives can use the hosted tab's original debugging session once its adapter supplies revocation and unsafe-input cleanup. Real Electron and Chromium checks verified Unicode text entry and Backspace. The hosted viewer still needs its keyboard integration.

The [hosted runtime input slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-hosted-input-report.md) uses those primitives for granted agent actions and admitted manual stream input. The agent's approved document must still match, and manual input must match the displayed revision before taking control. Key release stays on the original session, and unsafe input acknowledgments retire the tab. The panel integration follows the stream contract documented there.

The [hosted screenshot slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-screenshot-report.md) returns the default viewport through the existing tool after origin approval. The agent receives a bounded JPEG only if the same run, grant and top-level document still qualify after capture. Chromium verification covered approval, denial and a held screenshot after takeover. Clipped and full-page captures remain outside this slice.

The [hosted click slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1020-click-report.md) uses viewport CSS coordinates for a single left click under the same existing grant. Chromium verification covers a screenshot-to-click sequence, denial and takeover while a press is in flight. Hosted keyboard and click share the press and release acknowledgement code.

The [production admission research](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/hosted-admission/index.md) found that the ordinary run still opens via Desktop, while the hosted runtime only receives explicit fixture grants. Keep both of the existing tool's entry points. A first URL open creates the run's tab, and subsequent URL navigation stays in the tab it controls. Attaching to the selected tab uses the user's current authorized selection for the run's device and place, preserving that page. A missing, foreign, stale or ambiguous selection is refused. Site approval and tab identity remain separate checks.

### CLO-1027 — Admit both actions through the ordinary agent tool

Working chat: `cht_01MAW43M0FBRNPKH7S036CAYS7`. Extend the existing run composition, BrowserRepl and broker selection using trusted run and actor context and the current action and approval path. The runtime adapter supplies create, attach and navigation for the validated hosted target. Verify no Desktop fallback after a hosted route has been selected. Use the Store-backed normal tool path and the sandboxed Chromium fixture to cover both paths, approval denial, redirect origin checks, viewer detachment and takeover. Start with the run and broker code and avoid changes to `hosted.ts`, hosted input protocol and viewer while CLO-1026 owns them.

The [ownership contract](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/hosted-admission/ownership.md) identifies the authenticated command-entry source, the boundary between a run and a selected session, and the hybrid route that must carry the same enrolled authority.

The [first admission slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1027-first-slice.md) exercises both intents at the ordinary tool entry with a Store-backed run and an injected hosted adapter. The production selection provider remains unconnected until run capture, enrollment checks and the actual hosted target can be verified together.

The [execution capture slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1027-capture-report.md) records an authenticated owner binding for each committed first or resumed turn before launch. The disposable worker fixture covers re-pairing, Space relinking, queueing and rollback. This enables the next hosted runtime adapter to validate a real execution without reconstructing authority from the chat record.

The [runtime slice](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1027-runtime-report.md) exercises both actions through the existing computer tool, authenticated worker and sandboxed Chromium. The production provider remains off while CLO-1028 adds and verifies authorized selection and same-session display.

### CLO-1031 — Retain revocable Cloud execution authority

The relay currently authenticates a client and checks its credential and trust epochs for a live request. The worker receives only the owner identity and accessible Spaces. The authorization record is removed when the HTTP request ends, while an agent may retain the hosted tab after the viewer detaches.

Reuse the relay's workspace authorization, epoch and worker-peer checks for a bounded execution lease kept by the backend. The worker receives an opaque reference and originating client identity suitable for comparing an authorized selection. Credentials stay on the backend. Bind validation and revocation to the original credential, client trust, owner, Space, machine and worker peer. A missing lease or a changed connection does not authorize a replacement. Verify both revocation with no live viewer and normal agent continuation after an authorized viewer detaches. Negotiate the capability and preserve legacy workspace and Browser routes.

Delivered in `ce116a533` on `kachurun/devices`. Independent review passed after checking revocation on a database read failure. The verified standalone slice includes the target operation and schema used by the capability gate, which defaults off. CLO-1028 owns provider enablement and same-session Browser verification.

### CLO-1028 — Surface the same hosted tab in Browser

Depends on CLO-1027 and CLO-1031 for production enablement. Pass a server-authorized selection and session reference through the existing Browser panel and device transport. Bind the selection to the originating client as well as the execution and place. Keep the presentation lifetime separate from the agent grant, so a completed or relinquished run does not close an already visible authorized tab. An explicit close revokes the grant. Show an agent-controlled hosted tab even in Desktop without granting access to the separate device-routed native browser. Verify both paths on a disposable enrolled relay in the actual panel, including ordinary site approval, worktree switching and manual takeover.

The [opt-in checkpoint](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1028-integration-report.md) passed the disposable enrolled relay and real Browser panel checks and is pushed as `98f46fe5b`. The [default activation](https://github.com/reforma-ai/clowdy/blob/060bb1b9c6ce26c47f7bc14c2016c7cfc3127f96/.briefback/clo-281-browser-automation/remote-next/clo-1028-default-report.md) is in `b077cc00c`. Eligible Linux Cloud workers now support hosted turns on standard startup. The real panel opened the retained tab, and modern stream input took control and fenced the next agent action. A turn without negotiated grant support keeps its preexisting provider path. A hosted turn whose grant fails or is lost fails closed.

- [x] Exercise the same agent sequence in Electron and hosted Chromium, covering navigation, inspection, clicks, typing, screenshots and takeover in the tab the user sees.
- [x] Verify the hosted agent continues when the viewer hides or disconnects. Verify takeover stops input and late results in both hosts.
- [x] Confirm a host-specific primitive can report unsupported without adding a second tool or a parallel implementation of common commands.

## CLO-936 — Device-routed Desktop control

Depends on CLO-1020 and CLO-935. The [native controller plan](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/clo-936-plan.md) covers transport, the routed tab adapter and run admission on stock Electron. Keep the current manual native and hosted modes available while agent admission is verified.

- [ ] Exercise the real authenticated controller path with two disposable devices. Switching worktrees preserves the original grant's scope. Hiding the panel alone leaves the tab and grant usable.
- [ ] Disconnect Desktop during a pending action. Verify the tool reports unavailable, the run can use its other tools, and late actions/results cannot cross into a replacement connection or tab.
- [ ] Verify manual takeover, revocation and fresh attachment without replaying input.
