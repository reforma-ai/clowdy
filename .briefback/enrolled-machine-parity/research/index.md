# Enrolled machine workspace parity: research index

Task: CLO-757 "Full workspace parity for enrolled machines", parent CLO-177 "Separate shared backend from multi-machine execution". Research only: no production source, plan, commit or PR was changed.

## Question and scope

How can an enrolled machine (a worker paired to a collaboration backend) offer the same workspace as this computer (files, terminals, Git and worktrees, dev servers and previews, providers, chats and Space controls) without a separate SSH connection, while:

- a personal machine stays private to its account, with full workspace access for that account;
- explicitly sharing a machine with other members is a trust decision that gives them access to the machine's OS account, and the existing scoped sharing never widens silently;
- Space/chat authorization, membership revocation, backend/member/machine identity and local behavior are preserved;
- no new arbitrary network target access and no security bypass.

Settled by the user (not re-investigated): personal machines are private by default with full access for their owner; sharing with members is a trust decision; dedicated empty VPS or team machines are the intended shared environments; explicit confirmation of full-machine trust is recommended.

## Summary

- **Verdict:** feasible, but not a small change. The reuse path is a whole-machine environment, the same window model the SSH environments already use, where the SSH forward is replaced by a backend-relayed loopback channel. The renderer, the daemon HTTP/SSE/WebSocket contracts and the desktop components stay as they are. Scoped shared chats stay as they are.
- **Why not per-surface contracts:** the shared-chat contracts cover chat lifecycle only. Files, terminals, Git, worktrees, servers, previews and providers have no backend contract, and building each one would duplicate the daemon routes and the renderer views.
- **Current state:** Direct (API-key, incoming daemon) was retired in Stage 5. The SSH "Environments" (whole-window daemon over an SSH tunnel) still exist and still give full workspace parity for an SSH-reachable host, but they require SSH, which is what this task removes. Enrolled machines have only scoped shared-chat support today.
- **Largest gap:** there is no full-machine grant. Today a team share gives members `machine.ping` and Space-scoped chat operations, and nothing else. Full trust needs a new, separate grant with its own confirmation.
- **Largest risk:** the daemon has one bearer token and no per-user identity. Any relay access is the whole daemon, so the route-class decision and the owner check must be made before the daemon sees a request, in the relay and worker, and tested route by route.
- **Pages below** give the flow, the grant model, the parity matrix, and the recommended contract with stage boundaries and verification.

## Topic pages

- [transport-and-data-ownership.md](transport-and-data-ownership.md): how the window reaches a daemon today (local, SSH environment, backend), what each side owns, and what is stale in the old docs.
- [backend-machine-permissions.md](backend-machine-permissions.md): backend worker connection, machine use and grants, request durability, revocation behavior, and what a new grant must not change.
- [surface-parity-matrix.md](surface-parity-matrix.md): each workspace surface, the transport it needs, its current guard, and its disposition for an enrolled whole-machine environment.
- [trust-model-and-contract.md](trust-model-and-contract.md): route classes, the recommended contract and relay design, reconnect and revocation rules, stage boundaries, verification criteria, and the decisions the user still owns.

## Important files and modules

- `apps/daemon/src/backend/README.md` (Machines, Chats, Shared worker trust): the intended model and its limits.
- `apps/daemon/src/backend/machines.ts`: `canUse` (line ~116), `allowed` (~433), `revoke` (~333), grant and share handling.
- `apps/daemon/src/backend/access.ts`: Space and Organization policy.
- `apps/daemon/src/backend/machineSchema.ts`: `machines`, `machine_users`, `machine_grants` tables.
- `apps/daemon/src/backend/server.ts`: Bun server; the worker socket (`/v1/worker/connect`, close codes 4000–4002).
- `apps/daemon/src/backend/worker/worker.ts`, `ops.ts`: the worker's outbound connection, the operation refusal rules, the receipts.
- `apps/daemon/src/backend/worker/chats.ts`: the chat operations executed in-process by the daemon.
- `apps/daemon/src/daemon.ts` (~line 480–520): the worker is started inside the daemon with `defaultWorkerOps` and `chats.ops`.
- `apps/daemon/src/http/server.ts`, `guard.ts`: Bun.serve on `127.0.0.1`, Host and origin checks, bearer token.
- `packages/protocol/src/api.ts` (`ROUTES`, line 215): the daemon route table.
- `packages/protocol/src/backend.ts`: `BACKEND_MACHINE_OPS`, `BackendRequestEnvelope`, worker and server messages.
- `apps/desktop/src/renderer/daemon/transport.ts`: the `Transport` interface the window uses for every daemon call.
- `apps/desktop/src/renderer/daemon/httpTransport.ts`, `config.ts`: the HTTP implementation, built from `{ url, token }`.
- `apps/desktop/src/renderer/root.ts`: the window's one transport and `setAddress` on `daemonChanged`.
- `apps/desktop/src/main/remote/` (`service.ts`, `connection.ts`, `source.ts`, `probe.ts`, `ssh.ts`, `trust.ts`): the SSH environment lifecycle that a relay would reuse.
- `apps/desktop/src/main/backends/` (`service.ts`, `client.ts`, `secrets.ts`): backend session handling in main; `checkBackendPath` rules; the 8 MB buffered response limit.
- `apps/desktop/src/renderer/features/remote/` (`remoteStore.ts`, `useRemoteMode.ts`, `EnvironmentsPage.tsx`): the window's remote state and its guards.
- `apps/desktop/src/renderer/features/servers/serversStore.ts`: `SERVERS_REMOTE_NOTE` and `serversAreRemote`.
- `.briefback/unified-machine-connections/plan.md`, `stage4-evidence.md`, `stage5-evidence.md`, `security-review.md` and `security-parts/`: decisions, gaps, and the shared-machine findings WDD-01, WDD-02, WDD-03 and DP-03.

## Open questions (for the user, see the trust page)

1. Full trust per member only, or also a team-wide option with its own confirmation?
2. Which machine-administration routes stay owner-only even under full trust? Recommended: pairing, backend memberships, power, database, browser site access, tool permissions, archive retention, attribution, GitHub identity and provider credentials.
3. Are previews and dev servers in the first enrolled release, or a later stage with its own security review?
4. How are chats created in the whole-machine view attributed, given the daemon has no per-user identity?
5. Should full-trust members be able to approve one-time write or shell requests (`allow_once`), given WDD-01 and DP-03?
6. Does the enrolled environment sit beside SSH environments (recommended) or replace them later?

## Coverage limits

- Read only; nothing was run. No live hosts, app, daemon or backend were started, and no test suite was run.
- Guides were read by section (`apps/daemon/AGENTS.md` is about 580 KB, `apps/desktop/AGENTS.md` about 400 KB); the parts read were Layout, Runtime, Providers, Terminals, Remote environments, Preview servers, Security invariants and Traps.
- Codegraph is not indexed in this worktree, so the call graph was read with search and direct reads.
- Not read in full: `apps/daemon/src/backend/worker/chats.ts` beyond the op table; `apps/desktop/src/main/remote/connection.ts` beyond its constants and header; the terminal, fs-watch and interactive socket handlers; dictation, notifications and the native activity badge.
- Not verified: whether a daemon stop or restart route exists in the route table; whether dictation and notifications depend on the local machine only; the Windows paths.
- `.briefback/unified-machine-connections/stage4-evidence.md` describes "Direct" as the whole-window remote environment. That wording predates Stage 5, which retired Direct; see the transport page for the current split.
