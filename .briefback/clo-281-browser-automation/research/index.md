# Browser automation and visual feedback

Snapshot: 2026-11-28, with a current source update on 2026-12-04. Scope: CLO-281 research, covering agent browser control, visible observation, takeover, feedback, session boundaries and remote Linux. This is not an implementation plan or evidence that the task is complete.

Clowdy has agent tool registration, chat image attachments and local daemon transports, but the inspected code does not establish a managed browser session, live preview, takeover or annotation feature. BB's guide separates a fresh browser with a live thread preview from its desktop Browser tab, where sign-in, takeover and element annotations are available. Browser automation and safely sharing control are distinct problems.

- [Reference flow and Clowdy integration](flow.md) — current paths, user journeys, feedback and privacy
- [Approaches and remote hosting](approaches.md) — comparisons, ranked next investigations, open decisions and checks

Key sources: [BB agent browser](https://getbb.app/guides/agent-browser), `apps/desktop/src/main/security.ts`, `apps/daemon/src/engine/acp/bridge.ts`, `apps/daemon/src/runs/messages.ts`, `apps/daemon/src/http/server.ts` and `packages/protocol/src/api.ts`. External documentation was accessed 2026-11-28; individual links appear on the topic pages. Existing starting points: `.briefback/agent-factory/research/browser.md` and `remote.md`.

Open decisions: whether managed signed-in profiles are in scope; profile sharing and lifetime; whether takeover pauses a run or only browser calls; element versus screenshot annotations; desktop preview placement; target platforms and remote transport; permissions and retention of captures. These decisions affect the trust model and must be settled before implementation.

Coverage: source reading and primary documentation only. No live BB, Clowdy browser flow, operating-system login import, remote Linux, screen streaming, security or performance test was run. Searches of relevant paths are not proof that external agent tools lack browser capabilities. No dependencies, platform packaging or runtime compatibility were validated. Recommendations are hypotheses for validation.

- [Direct control of the embedded browser](direct-control.md) — current Electron/daemon boundaries, a desktop-initiated transport, takeover and screenshot attribution constraints
