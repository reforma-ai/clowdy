# Handoff: remote browser runtime

Paused on 2026-12-25 at the user's request. The tentative start is next week, when the user resumes the work. The prototype is unassigned and has no running agent.

## Context

- **CLO-544** tracks remote agent browser sessions under **CLO-281**. **CLO-932** is the first feasibility check, in To do. The user chose the native Desktop mode with remote network egress. The previous standalone Linux browser prototype is deferred.
- [Browser placement research](research/remote-browser-runtime.md) records the decision and the alternatives. [Earlier desktop proxy investigation](remote-next/index.md) records the containment and transport issues to revisit. The adjacent [browser control plan](plan.md) covers existing local automation.
- The research and handoff are on `clowdy/dev`, in the chat worktree. Resume from the task references. Confirm the tracked checkout before adding prototype files.

## Selected direction

- Where Clowdy Desktop provides a native browser, keep the tab in that Electron browser. Bind it to the selected remote environment before navigation. HTTP(S), WebSocket and DNS should use the remote machine's network, including requests to `localhost`. Sites see the remote network's public egress IP. The normal browser UI, agent actions and fixed emulation viewport remain in the existing tab.
- Create separate remote browser storage. The selected peer and connection lifetime determine session routing. Reuse the current action contract, approvals and takeover behavior. Hiding the panel or switching Spaces should keep normal agent work going while Desktop and the authorized connection are alive. Closing Desktop ends this mode's renderer. A standalone web client and browser work with no Desktop process are separate cases. The researched host-owned Chromium and streamed viewer remain an option for those cases.
- Orca has two distinct modes. In **This device**, a paired Desktop renders a native Electron tab and routes site traffic through the remote host. That host's public IP therefore says where traffic exits. In **Server (streamed)**, the host already owns the tab and can send compressed frames to web, desktop or mobile, with input sent back to the same tab. The server rejects screencast for a tab rendered by a separate Desktop client. A new tab opened in the web client requests server placement. Rechecked in Orca main `283da4972bddfe168af9fa242e65f95cdd23f684`. [Placement and egress](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/docs/site/content/docs/browser/overview.mdx#L45-L51), [server admission](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/src/main/runtime/browser/screencast/browser-screencasts.ts#L88-L111), [web placement](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts#L213-L221), [frame subscription](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/src/renderer/src/components/browser-pane/stream-remote/remote-browser-screencast-subscription.ts#L107-L154).

## Start with CLO-932

1. On an isolated Desktop and a disposable remote host, open the same localhost URL with distinct responses on the two machines. Verify the native tab sees the remote marker. Check remote-only DNS, HTTPS, WebSocket and the network exit recorded by a controlled endpoint. Exercise an agent action on the same tab with the panel closed.
2. Compare one authenticated route against the constraints in the [previous proxy investigation](remote-next/index.md). Verify separation of local and remote browser storage and no direct desktop egress when the remote connection is lost or replaced. Include subresources, workers and browser network channels in the containment checks.
3. Record the environments, observed behavior and remaining gaps. Choose supported transport scope after the prototype. Existing refusal of remote agent actions stays in effect until production containment and authorization are verified.

Evidence for the selected scope is source and documentation review plus the historical partial probes linked above. The current native remote route has not been implemented or verified. The task asks for an isolated prototype.
