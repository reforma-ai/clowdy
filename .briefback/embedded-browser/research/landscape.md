# Browser implementations and platform constraints

Sources inspected 2026-12-04. Both [BB](https://github.com/get-bb/bb) and [Orca](https://github.com/stablyai/orca) publish MIT-licensed repositories. Do not copy code without preserving applicable attribution and license terms.

## BB

BB's [desktop browser view manager](https://github.com/get-bb/bb/blob/main/apps/desktop/src/desktop-browser-view.ts) uses `WebContentsView`, a persistent partition, sandbox, context isolation and no Node integration. Its [URL policy](https://github.com/get-bb/bb/blob/main/apps/desktop/src/desktop-browser-policy.ts) accepts HTTP, HTTPS and `about:blank`. It handles downloads and distinguishes popup windows from page tabs; the manager clips native view bounds against the host viewport and tracks visibility. Its explicit permission handlers allow clipboard writes and prompt for origin-scoped microphone access; a single-tab microphone grant is rechecked after the prompt. These are implementation observations, not proof of BB's full security or compatibility.

BB's [agent browser guide](https://getbb.app/guides/agent-browser) distinguishes a fresh agent browser preview from a signed-in desktop Browser tab. A control bar offers takeover or stop and annotation works after takeover. Its [browser tools](https://getbb.app/marketplace/browser-tools) describe accessibility snapshots, screenshot and bounded control leases, with arbitrary JavaScript disabled by default. Imported logins and agent control are separate capabilities; this first browser need not expose its session to agents.

## Orca

[Orca's browser overview](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/browser/overview.mdx) describes worktree-scoped tabs, address search, history, find, downloads, link routing, popups, profiles and agent CLI access to the same browser. Remote traffic can be routed through a host; localhost meaning depends on that choice. Its [Design Mode](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/browser/design-mode.mdx) describes element HTML, computed styles, a cropped screenshot and source location when available as chat context. These are product claims from docs; the flows were not run.

Codex and Claude browser integration were not examined at source-code depth; public issue reports alone are insufficient to infer their architectures. BB and Orca provide concrete source and behavior references for this task.

## Electron

Electron's [web embedding guide](https://www.electronjs.org/docs/latest/tutorial/web-embeds) describes `WebContentsView` as main-process controlled and independently positioned; it discourages `<webview>` for stability and an iframe cannot reliably embed sites that prohibit framing. [WebContents](https://www.electronjs.org/docs/latest/api/web-contents) exposes navigation events, history, capture and loading states. Its [security guide](https://www.electronjs.org/docs/latest/tutorial/security) calls for no Node integration, sandbox, context isolation, session permission handlers and sender validation for untrusted content. Electron says it is not a web browser: Chrome features still require product work. Popup opener semantics, downloads, file selection, permission prompts and dialogs should be tested against real sites, not inferred from loading a page.

Future agent control should address visible ownership, stop/takeover and isolation of signed-in sessions before exposing commands. Element capture should identify the page and element, bound captured DOM/styles, handle stale selectors and avoid silently collecting sensitive content; screenshot attachment and source mapping are distinct enhancements. These are research directions, not implemented capabilities.
