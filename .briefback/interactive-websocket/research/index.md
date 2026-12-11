# Interactive WebSocket research

Task: CLO-746. Scope: feasible desktop-to-daemon and desktop-to-backend interactive transport, retaining HTTP file transfers, HTTPS authentication and existing HTTP clients. Source inspected at `4688547216cec7a8db3eeed2fdb094dc8750b598`; existing unrelated untracked security notes were present.

The parent clarified that desktop HTTP/SSE fallback and old-daemon compatibility are not required; coordinated upgrade is acceptable. Existing CLI, web and integration HTTP routes remain.

The daemon already has a central HTTP route dispatcher that can be reused after an authenticated upgrade, but its host, origin, protocol, body-limit and error handling are outside or around that dispatcher. The backend has a route table too, but authentication, special routes and request parsing live in `server.ts`'s HTTP handler. A socket adapter must explicitly retain those boundaries; passing arbitrary messages directly to route handlers would not be equivalent.

One multiplexed socket reduces connection setup, but logical priority alone cannot preempt a large message already queued on the same TCP stream. Keep bulk on HTTP and evaluate separate interactive and event/background sockets if bounded frames and scheduling do not meet the fixture's foreground target. CLO-745 measured bandwidth contention and full-history recovery; neither disappears merely by replacing HTTP with WebSocket.

- [Current paths and route reuse](paths.md)
- [Failure, recovery and integration options](recovery.md)

Important sources: `apps/daemon/src/http/server.ts`, `apps/daemon/src/backend/server.ts`, `apps/desktop/src/renderer/daemon/httpTransport.ts`, `apps/desktop/src/main/backends/client.ts`, `apps/daemon/src/backend/worker/worker.ts`, `.briefback/remote-transport/plan.md`, `.briefback/remote-transport/final-matrix.md`.

Open: exact socket frame/queue budgets, route allowlist and per-operation cancellation semantics require measurements and an implementation contract; credential revocation during an established socket needs a concrete revalidation mechanism. No live app, network behavior, source changes or tests were run. Not every route or event producer was inspected; the staged options are research proposals, not an approved implementation plan.
