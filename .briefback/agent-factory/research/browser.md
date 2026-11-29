# Browser automation and visual feedback

## Reference flow

BB's [agent browser guide](https://getbb.app/guides/agent-browser), accessed 2026-11-28, describes an agent driving a browser, showing its work, a person taking control, and attaching annotations as feedback. Its [Browser Automation plugin](https://getbb.app/marketplace/browser-automation) describes both a desktop browser and headless browsers on connected machines with an inline preview. The app/browser and the agent's tools are separate parts of the flow.

## Clowdy today

The desktop's `apps/desktop/src/main/security.ts` disables `webviewTag`, prevents attached webviews and locks navigation; `src/main/index.ts` opens external links through the system browser. The trusted app's CSP in `src/main/protocol.ts` limits network connections to loopback. These safeguards mean an in-app site is a new untrusted-content surface, not just a new tab in the existing privileged renderer. The daemon runs agent processes via `apps/daemon/src/runs/driver.ts`; the observed system tools do not establish a browser-control bridge. External tools provided by a user's agent may already offer browser automation; this was not tested.

## Candidate outcome

Provide a user-selected site or dev-server preview, attach it to a chat, let an agent inspect and interact, show the person what it is doing, and allow take-over, stop and annotated feedback. Keep browser pages isolated from the app bridge and from other sessions. Make actions, session ownership and authentication visible; do not assume local browser cookies should be imported automatically. Define what a remote browser sees at `localhost` and how its preview is streamed. A local-only first slice can be independent of Linux hosting; cross-host browser control is additional work.

Check a real multi-page form, interrupted control and take-over, site-created popups, navigation away, session isolation and restart, authenticated session handling, and an agent's screenshot/annotation round trip. Windows and Linux remote browser options require their own checks. We did not investigate existing OS browser-control integration, Electron design options or provider-specific browser tools in detail.
