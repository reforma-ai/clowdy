# Handoff: remote browser runtime

Paused on 2026-12-25 at the user's request. The tentative start is next week, when the user resumes the work. The prototype is unassigned and has no running agent.

## Context

- **CLO-544** tracks remote agent browser sessions under **CLO-281**. **CLO-932** is the first feasibility check, in To do. The existing Blocked state on CLO-544 records the unresolved desktop proxy approach. CLO-932 does not depend on that prototype.
- [Current research and verification matrix](research/remote-browser-runtime.md), committed as `6fef9a89d`. [Earlier desktop proxy investigation](remote-next/index.md) records the containment and transport issues with that approach. The adjacent [browser control plan](plan.md) is for existing local automation and does not plan this new runtime.
- The research and handoff are on `clowdy/dev`, in the chat worktree. Resume from the task references. Confirm the tracked checkout before adding prototype files.

## Direction to validate

- Keep one tab and action contract. Local Desktop can continue to present its Electron tab natively. For work on Linux, start by testing a dedicated headless Chromium process with the workspace daemon. Reuse agent state, approvals, action history and takeover semantics where they apply. If both engines are hosted differently, implement the platform-specific pieces behind the same contract.
- A remote viewer observes and controls the existing host-owned tab. The host owns its profile and emulation viewport. Closing or resizing the panel can change frame delivery or scaling. The agent should keep working and reconnect to the same tab even if the original viewing client is gone.
- Orca has two distinct modes. In **This device**, a paired Desktop renders a native Electron tab and routes site traffic through the remote host. That host's public IP therefore says where traffic exits. In **Server (streamed)**, the host already owns the tab and can send compressed frames to web, desktop or mobile, with input sent back to the same tab. The server rejects screencast for a tab rendered by a separate Desktop client. A new tab opened in the web client requests server placement. Rechecked in Orca main `283da4972bddfe168af9fa242e65f95cdd23f684`. [Placement and egress](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/docs/site/content/docs/browser/overview.mdx#L45-L51), [server admission](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/src/main/runtime/browser/screencast/browser-screencasts.ts#L88-L111), [web placement](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/src/renderer/src/web/preload-api/runtime/web-runtime-environments-api.ts#L213-L221), [frame subscription](https://github.com/stablyai/orca/blob/283da4972bddfe168af9fa242e65f95cdd23f684/src/renderer/src/components/browser-pane/stream-remote/remote-browser-screencast-subscription.ts#L107-L154).

## Start with CLO-932

1. On a disposable Linux worker with no display, launch sandboxed Chromium and open a loopback fixture with a different marker from localhost on the viewer's machine. Exercise representative agent navigation and form input.
2. Add a minimal web viewer for that tab. Try CDP tab frames and input locally on the worker, then a bounded frame stream to the viewer. Verify pointer and keyboard input, fixed emulation viewport on resize, and reconnect after the agent changes the page while no viewer is attached. Record exactly which parts use the real Clowdy action contract and which use a harness.
3. Record startup requirements, frame and input latency, and observed limits. Use the result to decide on Chromium packaging and viewer transport. Plan machine enrollment and SSH separately once scope is confirmed, including per-session access, takeover fencing, logins and file transfers.

Evidence so far is source and documentation review only. No Linux runtime, live frame transport, input performance or production access boundary has been exercised. The task asks for a prototype result, not a production remote browser rollout.
