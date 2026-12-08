# Collaboration backend foundation

Run independently of the execution daemon, from `apps/daemon`:

```sh
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/main.ts
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts users
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts user-create 'Alice'
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts team-create 'Engineering'
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts member-set TEAM_ID USER_ID member
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts member-remove TEAM_ID USER_ID
```

On a Linux host, the server package runs this as the `backend` role, beside or instead of the daemon, with its own service, settings file and data folder, and wraps the CLI below as `clowdy-server backend admin` (`../../server/README.md`, Roles; macOS and Windows hosts are covered there too).

Use a dedicated directory, separate from `CLOWDY_DATA_DIR`. The process generates a default user and personal team, saves their credentials and an administrative credential in `local-credentials.json` (0600), and publishes its listening port in `endpoint.json`. Treat the directory as secret. Additional user credentials are printed once by `user-create`; distribute them privately. The database stores only credential hashes. The CLI authenticates over HTTP; it does not open the database. Client exit does not stop the backend process.

By default the backend binds to `127.0.0.1` over plain HTTP. It rejects browser Origins and Host headers other than loopback names and the allowed hosts below. No universal password, provider runtime, execution filesystem access, or old database import is present. A database made by an earlier schema is refused at start (`PRAGMA user_version`); start on an empty directory.

Every request requires `Authorization: Bearer TOKEN` and `x-clowdy-backend-protocol: 1`. See `BackendRoutes` in `packages/protocol/src/backend.ts`. Administrative credentials provision users, teams and memberships. Client credentials can create/read Spaces and list eligible users only in their current teams. A team membership change takes effect on the next operation. Worker principals confer no client or administrative authority. Team admin is a persisted membership role; only the local backend administrator provisions membership in this stage.

## Tasks (Stage 2)

The backend owns canonical tasks per Space: numbering (`<prefix>-<n>`, prefix from the Space name), statuses, parent tree (8 levels) and dependencies without cycles, labels, comments, references to logical folders (`{ folderId, path }`, path relative), assignee, claims and machine-qualified work locations. Routes are `BackendTaskRoutes` in `packages/protocol/src/backend.ts`. Every write raises the Space's `revision`; a client re-reads the board when `GET /v1/spaces/:space/revision` changes.

- **Members** (client credentials) of the Space's team read and write tasks. An assignee must be a current member of that team; removing a member revokes both access and eligibility. `expectedRevision` on `PATCH` makes an update a compare-and-set (`409 conflict` when the task moved on).
- **Workers** (machine credentials) act for the machine's owner in Spaces the administrator granted, while the owner stays a member. They name the execution in `x-clowdy-chat` and `x-clowdy-run`; rows they write record `{ kind: 'agent', machineId, ownerUserId, chatId, runId }`.
- **Claims** are durable intent: `pending` on claim, then `accepted`, `failed` with a reason, or `released`, settled only by the claiming machine. A partial unique index allows one live (`pending`/`accepted`) claim per task, so concurrent claims from any number of processes produce one winner and `409` for the rest. A failed or released claim frees the task.

An execution daemon links a local project to a backend Space in its worker store (Machines below: `cli.ts link`). For a linked project the agent task tools (`clowdy task ...` and MCP `task_*`) call the backend with the machine's membership credential and the run's chat and run IDs, and the daemon refuses its local `task.*` commands for that project, so there is one writable store. An unreadable worker store fails the tool setup rather than falling back to local tasks.

Not moved yet: archive, delete, task start (`task.start` and chat creation from a task), the chat task list, external (Linear) sync and comment edit/delete stay local features of unlinked projects. The desktop does not read backend boards yet: Stage 7 points the renderer's task board and task commands at the Space's backend routes above with the member's client credential and polls `revision` (no push stream exists yet).

## Machines (Stage 3)

A machine is an execution daemon paired with a backend. Routes and messages are in `BackendRoutes` and `BackendWorkerMessage`/`BackendServerMessage` (`packages/protocol/src/backend.ts`); the service is `machines.ts`, the connection hub is in `server.ts`, the machine side is `worker/`.

**Identity and pairing.** The worker keeps `backend-worker.sqlite` (0600) in the daemon's data folder: a `machineKey` made once, one membership per backend (`backendId`, URL, machine ID, worker credential, optional pinned CA) and the project links. A member makes a one-time code (`POST /v1/pairings`, 10 minutes, single use, stored as a hash; an administrator may make one for a user with `admin.ts pairing-create USER_ID`). The worker redeems it with `POST /v1/pair`, the only route without a bearer, sending its `machineKey`, name, platform (`linux`, `darwin` or `windows`) and arch. The machine belongs to the code's maker. Re-pairing by the owner keeps the machine ID, shares and Spaces and rotates the credential; a machine still paired with another user is a `409`; a removed machine pairs again as a fresh personal machine. One worker holds memberships with any number of backends, each with its own machine ID and credential; IDs and credentials of one backend mean nothing on another.

```sh
# on the worker host (CLOWDY_DATA_DIR or the daemon's default data folder)
bun src/backend/worker/cli.ts pair https://backend.example:8443 CODE 'Mac mini' [--ca cert.pem]
bun src/backend/worker/cli.ts memberships | leave BACKEND_ID
bun src/backend/worker/cli.ts link PROJECT_ID BACKEND_ID SPACE_ID | unlink PROJECT_ID
bun src/backend/worker/main.ts   # the machine role alone; the daemon runs the same worker itself
```

**Who sees and uses a machine.** Personal by default: only the owner lists it (`GET /v1/machines`), reads it or sends requests. The owner shares it with one of their teams (`PATCH { teamId }`), optionally restricted to listed members (`allowedUserIds`). Everyone else, including teammates of a personal machine, gets `404` for the machine, exactly as for an unknown ID. Owner-only fields (`allowedUserIds`, `spaceIds`) are left out for other users. Leaving a team ends the owner's share with it and the member's access to its machines. `POST /v1/machines/:id/spaces` (owner while a member of the Space's team, or administrator) lets the worker act in a Space for its owner (Stage 2 task tools, Space-scoped requests). `DELETE /v1/machines/:id` unpairs: the credential stops working, the connection closes, live claims are released and open requests fail.

**Connection.** The worker dials out: `GET /v1/worker/connect` upgrades to a WebSocket with the worker credential, so the host needs no open port. It sends `hello` (platform, arch, version, supported ops); the backend answers `welcome` with its `backendId` and the machine ID, which the worker checks before it trusts the connection. The machine is `online` while that connection is open; `lastSeenAt` and the capabilities persist. A newer connection of the same machine replaces an older one. The worker reconnects with backoff (0.5 s doubling to 30 s) and picks up new or removed memberships within seconds. A backend on the same machine is reached the same way over loopback: the local optimization is a URL, not another protocol.

**Requests.** A user allowed on the machine creates `POST /v1/machines/:id/requests` with their own `requestId` (idempotent: the same key and content return the same request, other content is `409`), an `op`, a payload (64 KB), an optional Space/chat/run scope and a TTL (1 s to 1 h, 5 min by default). Only operations in `BACKEND_MACHINE_OPS` are accepted, forwarded or executed, and only when the worker advertised them; `owner` operations go only to the machine's owner. A Space-scoped request also needs the requester's membership in the Space's team and the machine's grant for it. Access is checked again before every delivery: a request whose sender lost the machine fails and never reaches the worker. States: `pending` → `delivered` (on the connection) → `accepted` (the worker stored its receipt) → `completed` or `failed`; `expired` only for a request never delivered before its TTL. The envelope carries `actor: { userId, owner }`, so an operation that would use personal credentials or files can refuse anyone but the owner. Stage 3 has one operation, `machine.ping`; later stages add task and chat dispatch.

**Delivery guarantees.** The backend persists every request and delivers those not yet acknowledged after each `hello`. The worker stores a receipt before it runs a request; a request delivered again (lost acknowledgment, reconnect) is answered from the receipt and never runs twice. Results are stored with the receipt and sent until the backend answers `result-ack`, so a result produced while the backend is down arrives after it returns. A worker that stops while a request runs reports it `failed` ("The worker restarted before the request finished") at its next start and never runs it again. A worker refuses an envelope addressed to another backend or machine, an expired one, and an operation it does not register.

**Transport outside loopback.** `startBackend` refuses a non-loopback address without TLS, and a wildcard address without allowed host names. `main.ts` reads `CLOWDY_BACKEND_HOST`, `CLOWDY_BACKEND_TLS_CERT` and `CLOWDY_BACKEND_TLS_KEY` (PEM files) and `CLOWDY_BACKEND_ALLOWED_HOSTS` (comma-separated names, such as a Tailscale name); `endpoint.json` records the URL, and `admin.ts` trusts `CLOWDY_BACKEND_CA` when the certificate is self-signed. Workers accept only `https://` URLs, or `http://` to their own loopback, and can pin a self-signed certificate with `--ca`. Worker credentials sit in the worker store in plain text under 0600, like `local-credentials.json`; an OS keychain is not used yet.

**Not in this stage.** Desktop UI for pairing, sharing and the machine list (Stage 7); task and chat operations over the request channel (Stages 4 and 5); push of request results to clients (clients poll `GET /v1/machines/:id/requests/:requestId`); certificate issuance and rotation; rate limiting of `POST /v1/pair` (codes have 128 random bits).

Later stages compose `BackendStore` and its separate database for tasks, machine grants, transcripts and settings. Existing execution services remain in the execution daemon until their stages replace the callers. The desktop's automatic launch of both roles belongs to Stage 7.

## Scoped settings (Stage 6)

`BackendSettingsRoutes` defines the shared API. `GET /v1/settings/user` reads the caller's preferences; `GET /v1/teams/:team/settings` and `GET /v1/spaces/:space/settings` read the named scope. `PUT` at each path replaces `{ values, revision }`; use the last read revision (zero for an empty scope). A stale revision returns `409`; omit a key to remove its override. Unknown keys are rejected rather than silently synchronized.

`GET /v1/spaces/:space/settings/resolved` returns values, their sources and the three source documents. Precedence is defaults, member preferences, Space overrides, team policy, in that order. Each setting is atomic: delegation profiles and pools replace as one validated document, preserving existing role, threshold and snapshot semantics rather than combining incompatible profiles. Members may edit only their own preferences. Only a current team admin may change team or Space settings. A granted worker reads resolved settings for its owner; it cannot change preferences or policy. Membership and machine grants are checked on every read.

Existing settings are classified as follows:

| Scope | Settings |
| --- | --- |
| Device UI | Theme, scale, window/layout, navigation, composer drafts and notification presentation stay on the desktop |
| Backend user, team policy, Space override | Branch prefix, PR attribution, delegation roles/model pool preferences and archive retention |
| Worker configuration | Physical paths, clone mappings, thread/process/concurrency limits, installed providers/models, agent configuration, provider quota observations and per-machine model selection |
| Worker security | Browser enablement/site access, filesystem/tool permissions and local credential use remain worker-local |
| Private local state | Provider/GitHub tokens, backend memberships and pinned CAs, native provider sessions, recovery, retention sweep/emptying markers and event purge state |

Model IDs in a delegation pool express preferences; they do not install models, copy provider credentials or assert availability on another machine. Workers still select from their own provider inventory and quotas. Backend credentials are namespaced by backend and principal; worker pairing credentials remain one membership per backend in the private worker store. This stage adds no credential transfer or fallback between accounts.

`worker/settings.ts: settingsForProject(dataDir, projectId)` is the execution integration hook. It resolves a linked project's backend settings using that machine's scoped membership, reads fresh on each call, and fails on denial or outage; only an unlinked project returns `undefined` for existing local behavior. It does not overwrite local `app_settings`. Stage 5 must consume it when preparing linked executions (and apply archive retention to backend history); Stage 7 must use the scoped routes for settings UI. Existing unlinked delegation/provider behavior is unchanged. Existing runtime consumers are not yet switched to this hook.
