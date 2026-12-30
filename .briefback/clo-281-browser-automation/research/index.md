# Browser automation and visual feedback

[Native Desktop browser on a remote device](../remote-next/native-desktop-plan.md) tracks the device binding, network containment, and agent admission work for CLO-544. The [same-carrier and DNS checks](native-ssh-prototype.md#follow-up-on-the-devices-worktree) record the result for the devices worktree.

## Remote browser runtime (2026-12-25)

[Browser placement for remote worktrees and the web client](remote-browser-runtime.md) compares the current Electron path, Orca's remote viewer, and a host-owned Chromium runtime. This research follows up on CLO-544. The earlier desktop proxy investigation is preserved under [remote-next](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/remote-next/index.md).

[Remote browser handoff](../handoff.md) records the user's choice of native Desktop rendering with remote network egress and links to CLO-932. The [native SSH prototype](native-ssh-prototype.md) records the observed routing and disconnect behavior, with a fixture that can be rerun.

## Initial investigation

Snapshot: 2026-11-28, with a current source update on 2026-12-04. Scope: CLO-281 research, covering agent browser control, visible observation, takeover, feedback, session boundaries and remote Linux. This is not an implementation plan or evidence that the task is complete.

Clowdy has agent tool registration, chat image attachments and local daemon transports, but the inspected code does not establish a managed browser session, live preview, takeover or annotation feature. BB's guide separates a fresh browser with a live thread preview from its desktop Browser tab, where sign-in, takeover and element annotations are available. Browser automation and safely sharing control are distinct problems.

- [Reference flow and Clowdy integration](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/flow.md) — current paths, user journeys, feedback and privacy
- [Approaches and remote hosting](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/approaches.md) — comparisons, ranked next investigations, open decisions and checks

Key sources: [BB agent browser](https://getbb.app/guides/agent-browser), `apps/desktop/src/main/security.ts`, `apps/daemon/src/engine/acp/bridge.ts`, `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/http/server.ts` and `packages/protocol/src/api.ts`. External documentation was accessed 2026-11-28; individual links appear on the topic pages. Existing starting points: [browser.md in Git](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/agent-factory/research/browser.md) and `remote.md`.

Open decisions: whether managed signed-in profiles are in scope; profile sharing and lifetime; whether takeover pauses a run or only browser calls; element versus screenshot annotations; desktop preview placement; target platforms and remote transport; permissions and retention of captures. These decisions affect the trust model and must be settled before implementation.

Coverage: source reading and primary documentation only. No live BB, Clowdy browser flow, operating-system login import, remote Linux, screen streaming, security or performance test was run. Searches of relevant paths are not proof that external agent tools lack browser capabilities. No dependencies, platform packaging or runtime compatibility were validated. Recommendations are hypotheses for validation.

- [Direct control of the embedded browser](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/direct-control.md) — current Electron/daemon boundaries, a desktop-initiated transport, takeover and screenshot attribution constraints

## Codex-style browser control (2026-12-04)

Scope: how to give agents browser control that matches the Codex Browser Use design (numbered accessibility text, diffs, shared control with an agent cursor, out-of-band screenshots, per-call titles, one JS tool). Read in this order; each page lists its own limits.

- [Codex reference](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/codex-reference.md) — the owner's pasted evidence from one Codex session, kept as the target design, with its gaps
- [Clowdy seams](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/clowdy-seams.md) — where each piece plugs into today's code, with a seam table and risks (read from source, nothing run)
- [Shared control and agent cursor](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/electron-shared-control.md) — Electron 45 probes: user and agent input coexisting, cursor overlay, lease states, page events
- [Accessibility snapshots and element actions](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/electron-ax-actions.md) — CDP accessibility tree, refs, diffs and token sizes measured on five pages; acting by ref, background work and screenshots are inference
- [Agent browser landscape](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/landscape-agent-browsers.md) — Playwright MCP, Chrome DevTools MCP, Anthropic, OpenAI, others: tool shape, tokens, approvals, handoff (vendor claims marked)
- [Reusing the workflow sandbox](https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/clo-281-browser-automation/research/workflow-sandbox-reuse.md) — which parts of the QuickJS sandbox a browser REPL can share and what differs

Coverage: probes ran on macOS only, with a hidden or off-screen window and synthetic input, never real user input or a focused window. Token costs of the target design were not measured. No public source confirms that models are trained for the Codex tool shape, so that premise rests on the owner's observation.
