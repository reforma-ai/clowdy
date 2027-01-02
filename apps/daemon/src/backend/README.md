# Collaboration backend foundation

Run independently of the execution daemon, from `apps/daemon`:

```sh
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/main.ts
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts users
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts user-create 'Alice'
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts org-create 'Engineering' USER_ID
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts member-set ORG_ID USER_ID member [all|SPACE_ID,SPACE_ID]
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts member-remove ORG_ID USER_ID
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts user-disable USER_ID   # user-enable USER_ID
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts credential-reset USER_ID
CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/admin.ts audit [ORG_ID]
```

On a Linux host, the server package runs this as the `backend` role, beside or instead of the daemon, with its own service, settings file and data folder, and wraps the CLI below as `clowdy-server backend admin` (`../../server/README.md`, Roles; macOS and Windows hosts are covered there too).

Use a dedicated directory, separate from `CLOWDY_DATA_DIR`. The process generates a default user and personal team, saves their credentials and an administrative credential in `local-credentials.json` (0600), and publishes its listening port in `endpoint.json`. Treat the directory as secret. Additional user credentials are printed once by `user-create`; distribute them privately. The database stores only credential hashes. The CLI authenticates over HTTP; it does not open the database. Client exit does not stop the backend process.

By default the backend binds to `127.0.0.1` over plain HTTP. Native API requests reject browser Origins, and the backend accepts only loopback and configured Host names. Static web pages (`web.ts`): when a `web/` folder sits beside `backend.js` (the Linux server package) or `CLOWDY_BACKEND_WEB_DIR` names one, the exact paths of its files answer `GET` and `HEAD` from an allowed host without a credential or the protocol header, whatever the Origin, with a strict content security policy. The dedicated browser authentication service uses `/auth/*`; native `/v1/*` requests retain their existing protocol and Origin guards (`../../server/README.md`, Web pages). No universal password, provider runtime or execution filesystem access is present.

The schema version is `PRAGMA user_version` (48). At startup, v9 through v47 upgrade sequentially through each schema to v48. Each step takes a private, compatible backup beside the database (`backend.v<version>-<time>-<suffix>.sqlite`) and runs in a transaction. An unsupported schema is refused. Recovery requires a compatible backup, a stopped backend and preservation of the current database first; changes made after the backup are not in the restored database. See the server README for package recovery.

Every native API request requires `Authorization: Bearer TOKEN` and `x-clowdy-backend-protocol: 1`. See `BackendRoutes` in `packages/protocol/src/backend.ts`. Worker principals confer no client or administrative authority.

## Organizations and Space access (v10)

An account (`users`) belongs to the backend; an Organization (stored as `teams`, IDs unchanged) holds Spaces and memberships, and one account can belong to several. `access.ts` is the one policy every service asks:

- **Roles and scope.** A membership is `admin` or `member`. Administrators and members with **All Spaces** reach every Space of the Organization, later ones included; a member with **Selected Spaces** reaches only the Spaces granted to the membership (`membership_spaces`) and does not see the others in `GET /v1/spaces`. The Organization's people list (`GET /v1/users?teamId=`) shows an administrator every active member, and anyone else only themself and the people who share at least one of their Spaces. Existing v9 memberships keep All Spaces.
- **Who changes what.** The server's administrative credential (`local-credentials.json`, the CLI) provisions accounts and Organizations (`org-create`, alias `team-create`, needs the first administrator and adds it in the same write), adds memberships, disables accounts and resets credentials. An Organization administrator changes the role and scope of existing members of that Organization, removes them, makes its shared Spaces, manages its AI profiles, policy and GitHub grants, and reads its audit log; adding people uses scoped invitations (below). Every Organization keeps an active administrator: a demotion, removal or disablement that would leave none is a `409`, checked inside the write lock, so concurrent changes cannot both pass.
- **Space access everywhere.** Task, comment, label, archive, folder, chat, settings, AI profile, assignee and GitHub routes check access to that exact Space. Assignees and the Space's people list hold only those who reach it; an existing assignment stays when its person loses access, and re-sending it keeps it. A worker acts only where its owner still reaches the Space; a machine grant never widens access. An administrator reads no private chat of someone else.
- **Chat access.** Only the creator can open or continue a chat through the backend, including chats previously marked as shared. Team members can still see a chat's activity on their task without opening its transcript. The machine account runs the chat and can access its local files and processes.
- **Machine chat metadata on shared tasks.** A chat running on a linked project registers metadata on a task through `POST /v1/spaces/:space/tasks/:task/local-chats` (`machine_chats`), or through `task_link` and `task_create`. The backend keeps metadata only (task, machine, owner, chat ID, project ID, and run status), never a title, message, or transcript. Live run status updates come from the worker's lightweight activity signal rather than transcript replication. Members see teammates' work on a task as an unopenable private entry with its owner and status, while only the owner sees and opens their own chat on that machine. A record disappears from reads when its machine no longer acts in the Space for its owner.
- **Revocation.** Removing a membership or narrowing its scope takes effect on the next request. The user's machines lose their grants for the Spaces taken away and their live claims there are released, and the Space revisions move so clients read again. The desktop drops a Space's board and people when the backend refuses it.
- **Disablement and recovery.** A disabled account's member credentials stop at once and it reaches no Organization. Its machines stop as well: their worker credentials are refused, their connections close, nobody else can use them and no pairing code is made for the account. Its history, memberships and machine Space grants stay for when it is enabled; full workspace grants it held or gave on its machines are deleted for good. A machine whose owner lost a Space no longer writes transcript into that Space's chats. `credential-reset` revokes every member credential of the account and prints a new one once. Browser sign-in, passwords and setup/recovery links are available through the separate authentication service (see [account setup](../../server/README.md#account-setup-and-desktop-sign-in)).
- **Audit.** Organization creation, membership changes and removals, account creation, disablement, enablement, credential resets and the upgrade are kept in `audit_events` with the acting principal (`GET /v1/audit`). Account events name the account's Organizations, so their administrators see them too. No credential is recorded.

## Tasks (Stage 2)

The backend owns canonical tasks per Space: numbering (`<prefix>-<n>`, prefix from the Space name), statuses, parent tree (8 levels) and dependencies without cycles, labels, comments, references to logical folders (`{ folderId, path }`, path relative), assignee, claims and machine-qualified work locations. Routes are `BackendTaskRoutes` in `packages/protocol/src/backend.ts`. Every write raises the Space's `revision`; a client re-reads the board when `GET /v1/spaces/:space/revision` changes.

- **Members** (client credentials) of the Space's team read and write tasks. A task can be assigned to a current team member of its Space. Removing a team member revokes both access and eligibility. `expectedRevision` on `PATCH` makes an update a compare-and-set (`409 conflict` when the task moved on).
- **Workers** (machine credentials) act for the machine's owner in Spaces the administrator granted, while the owner stays a member. They name the execution in `x-clowdy-chat` and `x-clowdy-run`; rows they write record `{ kind: 'agent', machineId, ownerUserId, chatId, runId }`.
- **Claims** are durable intent, bound to an exact execution: a worker claim names (`x-clowdy-chat`) a chat of the Space registered in `machine_chats` for that machine, or it is `403`; a done or canceled task is a `409` (also when accepting a pending claim). `pending` on claim, then `accepted`, `failed` with a reason, or `released`, settled only by the claiming machine. A partial unique index allows one live (`pending`/`accepted`) claim per task, so concurrent claims from any number of processes produce one winner and `409` for the rest. A failed or released claim frees the task.

An execution daemon links a local project to a backend Space in its worker store (Machines below: `cli.ts link`). For a linked project the agent task tools (`clowdy task ...` and MCP `task_*`) call the backend with the machine's membership credential and the run's chat and run IDs, and the daemon refuses its local `task.*` commands for that project, so there is one writable store. An unreadable worker store fails the tool setup rather than falling back to local tasks.

Task start and chat creation from a task live in the chat routes (Chats below). The rest of the task features have backend routes in `BackendTaskRoutes`:

- **Assignees.** `GET /v1/spaces/:space/assignees` lists the Space's human members eligible for task assignment.
- **Archive.** `POST .../tasks/:task/archive` (`{ cancel? }`) archives the task with the tasks inside it that are on the board, as one batch with one `archivedAt`. A live claim refuses it (`409`), except one held by the calling worker's own chat, which the archive releases. An open task refuses it (`400`) unless `cancel` moves it to Canceled in the same write. `POST .../unarchive` restores the batch and is refused while the parent is archived. Archived tasks leave the board (`GET .../tasks`); `GET /v1/spaces/:space/archive?limit=&after=` pages them, latest batch first, and `task.archivedAt` marks them in detail reads. An archived task takes no claim, no chat link and no new children. Members and granted workers archive and restore.
- **Delete.** `DELETE .../tasks/:task`, members only, `409` while claimed. Dependents lose the dependency, the tasks inside move to its parent, and its comments, labels, references, locations, claims and chat links go with it.
- **Comments.** `PATCH` and `DELETE .../tasks/:task/comments/:comment`. Only the author edits (the same member, or an agent on the same machine), which sets `editedAt`; the author or a team admin deletes.
- **Labels.** `POST /v1/spaces/:space/labels`, `PATCH` and `DELETE .../labels/:label`, members only. Names are unique per Space regardless of case; `color` is one of `TASK_LABEL_COLORS`, the next one when absent. Deleting takes the label off every task. Task writes still create a missing label by name.
- **Locations.** `PATCH .../tasks/:task/locations/:location` (`{ path?, prUrl? }`, `prUrl: null` clears) by the worker of the location's machine.
- **Chat task list.** `POST /v1/spaces/:space/chats/:chat/tasks` links a task (archived and canceled ones are refused) and `GET` lists the chat's tasks, archived ones included. A reader of the chat or the worker of the machine the chat is pinned to uses them.
- **Statuses** are the six defaults of each Space (Backlog, To do, In progress, Review, Done, Canceled); there are no status routes, as the app has no status editing.
- **Attachments.** Backend tasks store file attachments directly via `POST/GET/DELETE /v1/spaces/:space/tasks/:task/attachments` and the `task_attach`/`task_detach` agent tools.
- **Task retention.** `GET/PUT /v1/spaces/:space/task-retention` reads or changes a Space's two retention periods. A Space administrator can preview changes through `POST /v1/spaces/:space/task-retention/preview`. New Spaces start with 14 days to archive and 30 days to delete. Spaces created before this feature must enable automatic deletion, and a new policy that enables or shortens deletion leaves at least seven days before it can take effect. Archived tasks imported to a Space with the untouched default are preserved until an administrator enables deletion. A backend sweep applies the policies to eligible tasks and deletes their stored files after the database commit.
- **Text storage and request limits.** With `textLimitBytes` (`textQuota.ts`) a write is charged to the Organization inside its transaction, after it was made: a refusal is `413 too_large` and rolls it back. A request that finds its Space already made, or moves it where it is, is not charged as a new one. With `requestLimits` (`http/accountLimits.ts`) an account gets a number of reads and writes a minute over HTTP, its interactive sockets and its machines, and `429 rate_limited` after that. The connection of a machine (`http/workerHub.ts`) has its own allowance and slows down instead of failing. With `machineLimit` an account pairs that many machines (`machines/pairing.ts`); one it already has can always pair again. A new route that adds text to a Space belongs in `ADDING_ROUTE`, and a new table of such text in `TEXT_TABLES` or `TASK_TEXT_TABLES`. See Text storage and request limits in the server README for the settings. On every backend a machine keeps at most 100 waiting and 100 finished requests, the machines of an account (removed ones too) at most 50,000 registered chats with up to 500 tasks linked by reports to each, and personal notes keep the last 200 answers for repeated requests.
- **Attachment storage usage.** `GET /v1/spaces/:space/task-attachment-usage` reports aggregate Organization usage and the ceiling, if configured, and the text storage as `text` when it is limited. Attachment bytes are charged to the Organization that holds the Space, including its detached attachments. Holds for failed physical deletions are retried by the backend.

The agent tools of a linked project cover the same features with their local names: `task_list` (`--mine` reads the chat's backend task list, `--archived` the archive), `task_get`, `task_create` (links the new task to the run's chat and says `linked: false` with the reason when the chat is not a backend chat of this machine), `task_update`, `task_comment`, `task_comments`, `task_link`, `task_archive` and `task_unarchive` (one task after another; an error names the ones already done), `task_claim`, `task_release`, `task_assignees`, `task_attach`, `task_detach`, `task_location_add`, `task_location_update` and `task_location_remove`. Agents do not delete tasks or curate labels, as before.

The daemon refuses its local `task.*` commands for a linked project, so nothing writes the local store for it. The desktop does not read backend boards yet: Stage 7 points the renderer's task board, archive, comments, labels and task commands at the routes above with the member's client credential and polls `revision` (no push stream exists yet). Until then the local snapshot of a linked project shows no tasks.

## Machines (Stage 3)

A machine is an execution daemon paired with a backend. Routes and messages are in `BackendRoutes` and `BackendWorkerMessage`/`BackendServerMessage` (`packages/protocol/src/backend.ts`); the service is `machines.ts`, the connection hub is in `http/workerHub.ts`, the machine side is `worker/`.

**Identity and pairing.** The worker keeps `backend-worker.sqlite` (0600) in the daemon's data folder: a `machineKey` made once, one membership per backend (`backendId`, URL, machine ID, worker credential, optional pinned CA) and the project links. A member makes a one-time code (`POST /v1/pairings`, 10 minutes, single use, stored as a hash; an administrator may make one for a user with `admin.ts pairing-create USER_ID`). The worker redeems it with `POST /v1/pair`, the only route without a bearer, sending its `machineKey`, name, platform (`linux`, `darwin` or `windows`) and arch. The machine belongs to the code's maker. Re-pairing by the owner keeps the machine ID, shares and Spaces and rotates the credential; a machine still paired with another user is a `409`; a removed machine pairs again as a fresh personal machine. One worker holds memberships with any number of backends, each with its own machine ID and credential; IDs and credentials of one backend mean nothing on another.

```sh
# on the worker host (CLOWDY_DATA_DIR or the daemon's default data folder)
bun src/backend/worker/cli.ts pair --url=https://backend.example:8443 --code=CODE --name='Mac mini' [--ca cert.pem]
bun src/backend/worker/cli.ts memberships | leave BACKEND_ID
bun src/backend/worker/cli.ts link PROJECT_ID BACKEND_ID SPACE_ID
bun src/backend/worker/main.ts   # the machine role alone; the daemon runs the same worker itself
```

**Who sees and uses a machine.** Every machine is owned strictly by the user who paired it: only the owner lists it (`GET /v1/machines`), reads it, opens its workspace tunnel, or sends requests. Anyone else, including teammates in the same Organization, gets `404` for the machine, never a hint it exists. An owner's machine can act in every Space the owner reaches (Stage 2 task tools, Space-scoped requests) without separate per-Space grants. `DELETE /v1/machines/:id` unpairs: the credential stops working, the connection closes, live claims are released and open requests fail.

**Unified daemon tunnel.** `BackendDaemonTunnel` (`apps/daemon/src/backend/workspace/tunnel.ts`) multiplexes authorized HTTP requests, `/v1/events` SSE streams, and `/v1/interactive` WebSocket frames over the existing authenticated worker WebSocket under `/v1/machines/:machineId/daemon/v1/*`. Every tunneled request carries an actor context (`{ userId, owner, spaceIds }`, bound to the connection's `backendId` and `machineId`), enforced in-process at the worker against a deny-by-default route and command allowlist (`packages/protocol/src/backendWorkspace.ts`). Revocation epochs (user epochs and controller epochs) are tracked and checked backend-side on every open, response, and sweep so controller revocation and account disablement close held connections and reject further requests. One account holds at most 128 tunneled requests and 64 execution grants over all its machines, besides the limits per machine, so it cannot take the whole relay. A request for a machine whose connection just ended, or for any machine right after the backend started, waits up to 7 s for it to return (`workspace/deviceReturns.ts`) instead of failing: a restart of either side then costs the client one wait and no retries. A machine that is refused, or away for longer, answers `The machine is offline` at once.

**Connection.** The worker dials out: `GET /v1/worker/connect` upgrades to a WebSocket with the worker credential, so the host needs no open port. It sends `hello` (platform, arch, version, supported ops); the backend answers `welcome` with its `backendId` and the machine ID, which the worker checks before it trusts the connection. The machine is `online` while that connection is open; `lastSeenAt` and the capabilities persist. A newer connection of the same machine replaces an older one. The worker reconnects every 0.5 s for the first few tries, then with backoff (doubling to 30 s), and picks up new or removed memberships within seconds. A backend on the same machine is reached the same way over loopback: the local optimization is a URL, not another protocol.

**Requests.** The machine's owner creates `POST /v1/machines/:id/requests` with their own `requestId` (idempotent: the same key and content return the same request, other content is `409`), an `op`, a payload (64 KB), an optional Space/chat/run scope and a TTL (1 s to 1 h, 5 min by default). Only operations in `BACKEND_MACHINE_OPS` are accepted, forwarded or executed, and only when the worker advertised them. A Space-scoped request also needs the owner's membership in the Space's team. Access is checked again before every delivery: a request whose sender lost access fails and never reaches the worker. States: `pending` → `delivered` (on the connection) → `accepted` (the worker stored its receipt) → `completed` or `failed`; `expired` only for a request never delivered before its TTL. The envelope carries `actor: { userId, owner }`. Stage 3 has one operation, `machine.ping`; later stages add task and chat dispatch.

**Delivery guarantees.** The backend persists every request and delivers those not yet acknowledged after each `hello`. The worker stores a receipt before it runs a request; a request delivered again (lost acknowledgment, reconnect) is answered from the receipt and never runs twice. Results are stored with the receipt and sent until the backend answers `result-ack`, so a result produced while the backend is down arrives after it returns. A worker that stops while a request runs reports it `failed` ("The worker restarted before the request finished") at its next start and never runs it again. A worker refuses an envelope addressed to another backend or machine, an expired one, and an operation it does not register.

**Transport outside loopback.** `startBackend` refuses a non-loopback address without TLS, and a wildcard address without allowed host names. `main.ts` reads `CLOWDY_BACKEND_HOST`, `CLOWDY_BACKEND_TLS_CERT` and `CLOWDY_BACKEND_TLS_KEY` (PEM files) and `CLOWDY_BACKEND_ALLOWED_HOSTS` (comma-separated names, such as a Tailscale name); `endpoint.json` records the URL, and `admin.ts` trusts `CLOWDY_BACKEND_CA` when the certificate is self-signed. Workers accept only `https://` URLs, or `http://` to their own loopback, and can pin a self-signed certificate with `--ca`. Worker credentials sit in the worker store in plain text under 0600, like `local-credentials.json`; an OS keychain is not used yet.

**Not in this stage.** Desktop UI for pairing and the machine list (Stage 7); push of request results to clients (clients poll `GET /v1/machines/:id/requests/:requestId`); certificate issuance and rotation. (`POST /v1/pair` is rate-limited per peer and per pairing code, and pairing codes carry 128 random bits.)

Later stages compose `BackendStore` and its separate database for tasks, transcripts and settings. Existing execution services remain in the execution daemon until their stages replace the callers. The desktop's automatic launch of both roles belongs to Stage 7.

## Scoped settings (Stage 6)

`BackendSettingsRoutes` defines the shared API. `GET /v1/settings/user` reads the caller's preferences; `GET /v1/teams/:team/settings` and `GET /v1/spaces/:space/settings` read the named scope. `PUT` at each path replaces `{ values, revision }`; use the last read revision (zero for an empty scope). A stale revision returns `409`; omit a key to remove its override. Unknown keys are rejected rather than silently synchronized.

`GET /v1/spaces/:space/settings/resolved` returns values, their sources and the three source documents. Precedence is defaults, member preferences, Space overrides, team policy, in that order. Each setting is atomic: delegation profiles and pools replace as one validated document, preserving existing role, threshold and snapshot semantics rather than combining incompatible profiles. Members may edit only their own preferences. Only a current team admin may change team or Space settings. An owner's worker reads resolved settings for its owner; it cannot change preferences or policy. Membership and owner Space access are checked on every read.

Existing settings are classified as follows:

| Scope | Settings |
| --- | --- |
| Device UI | Window and panel sizes, what is open, navigation, notifications and hardware choices stay in the app |
| Personal preferences (`/v1/preferences`) | Language, panel order and list layout, chat and diff behavior, new chat defaults, and the agent and Git habits the app writes to each device: Autopilot profiles without permissions, delegation, worktree start, branch prefix, attribution, Sync after commit, archive retention |
| Team policy, Space override | Branch prefix, PR attribution, delegation roles/model pool preferences and archive retention |
| Worker configuration | Physical paths, clone mappings, thread/process/concurrency limits, installed providers/models, agent configuration, provider quota observations and per-machine model selection |
| Worker security | Browser enablement/site access, filesystem/tool permissions and local credential use remain worker-local |
| Private local state | Provider/GitHub tokens, backend memberships and pinned CAs, native provider sessions, recovery, retention sweep/emptying markers and event purge state |

**Personal preferences** (`preferences.ts`). `GET /v1/preferences` answers `{ values, revision }` and `PATCH /v1/preferences` takes `{ values, onlyIfUnset? }` with the changed names only: the others keep what they have, so the latest change of each name wins and no revision is asked for. `onlyIfUnset` fills only the missing ones, which is how a device offers the choices it had before. The backend does not read the values, so a new preference needs no backend release. Clients only: a machine gets `403`. Limits are `PREFERENCE_LIMITS`. An older backend answers `404`, and each device then keeps its own. The app side is `packages/app/src/stores/accountPreferences.ts`.

**Usage totals** (`usage.ts`, schema 47). A daemon sends the totals of its Usage page (`worker/usageSync.ts`) to every backend it is paired with, a minute after it starts, on each connection and every hour. Each gets the IDs of its own Spaces only. It reads the digests of the periods (`GET /v1/usage/sources/:source`) and puts the ones that differ (`PUT` at the same path), so neither side remembers what was sent. A month replaces its days. `usagePeriodsSchema` lists everything a device can say and refuses the rest: a date, the ID of a Space, an agent, a model and counts. The totals belong to the owner of the machine. `GET /v1/usage/counts` answers them to that person's clients and to nobody else, `PATCH /v1/usage { sync: false }` deletes them and refuses new ones until it is switched on again.

**Push notifications** (`push/`, schema 51). A phone registers with `PUT /v1/session/push` and leaves with `DELETE`, both only with the credential of an app session. The row belongs to that credential and is deleted with it, a token belongs to one row, and an account keeps its ten latest phones. Disabling an account deletes its rows, and expired sessions are cleared every minute. Every read also joins the live credentials, so a session that cannot sign in gets no push. Without keys for the platform the answer is `{ active: false }` and nothing is kept (`../../server/README.md`, Push notifications).

- **Browser sessions.** `GET /v1/session/push` returns the active Web Push configuration and public VAPID key to a signed-in client. A browser session registers `platform: 'web'` with `PUT` and unregisters with `DELETE`. Its subscription references `browser_sessions`, so access-token refresh keeps it and session deletion removes it. An account keeps its ten latest browser subscriptions, separately from its phones. Delivery joins live sessions, active users and unrevoked machines. Expired sessions receive no notifications. Moving an endpoint to another session removes its old registration. Both HTTP and interactive socket writes update the worker's push state.
- **Web Push.** `push/web.ts` encrypts a visible notification with RFC 8291 `aes128gcm` and signs RFC 8292 VAPID ES256 claims using `node:crypto`. `web_push_keys` stores one generated key pair, loaded with an insert-on-conflict followed by a read so replicas agree. Optional VAPID environment variables override it without replacing the saved identity. The provider accepts validated public HTTPS endpoints and P-256 subscription keys, refuses private IP literals and internal hostnames, checks DNS answers and pins the HTTPS connection to a public IP while retaining the original TLS identity. Redirects are disabled. HTTP 404/410 removes only the matching session, endpoint and registration version. Web Push never sends silent removals.
- **Machine** (`worker/pushEvents.ts`). The hub sends `push-state` to a worker that advertised `push`, after `welcome` and within about a second of a change. While it is active the machine watches the chats of its owner in all projects, linked or not, for the transitions of `notifyActivity.ts`. It waits 30 seconds, reads the chat again and sends `push` when it is still unread, waiting or failed. The owner's app on that computer and their phone through the tunnel share one read state. A failure is read through the key `failure:<chatId>` (`failureReadId`), which the app sends only to a daemon that reports `failureReads` in its activity snapshot, and in a request of its own. The chat of another member is never sent. Nothing is watched while no backend is active, and events that wait are dropped when the connection ends.
- **Delivery** (`push/service.ts`). An event is checked field by field, at most 30 a minute for a machine, and dropped when it is not valid. Each phone's choices filter it, and the text is the app's own in the phone's language. Requests to Google and Apple run outside the worker's queue and outside a transaction, with one more try after a `429`, a `5xx`, no answer or a renewed access token. `UNREGISTERED`, `410` and `BadDeviceToken` delete the registration. Titles are never stored, and neither titles nor tokens are logged.
- **Providers.** `push/fcm.ts` speaks FCM HTTP v1. `push/apns.ts` uses `node:http2`, because Bun's `fetch` cannot speak HTTP/2 to Apple, and only the production service, so a build signed for development gets no pushes.

A value of `settings/resolved` whose source is `default` was chosen by nobody. It is no policy: the execution daemon then uses the choice of its own computer (`chosenSetting` in `worker/settings.ts`), which the app keeps equal to the person's preferences.

Model IDs in a delegation pool express preferences; they do not install models, copy provider credentials or assert availability on another machine. Workers still select from their own provider inventory and quotas. Backend credentials are namespaced by backend and principal; worker pairing credentials remain one membership per backend in the private worker store. This stage adds no credential transfer or fallback between accounts.

`worker/settings.ts` (`settingsForProject(dataDir, projectId)`, `spaceBranchPrefix`, and `SpaceSettingsPolicies`) is the execution integration hook. It resolves a linked project's backend settings using that machine's scoped membership, reads fresh on each call, and fails on denial or outage; only an unlinked project returns `undefined` for existing local behavior. It does not overwrite local `app_settings`. The execution daemon consumes `spaceBranchPrefix` for linked worktrees and `SpaceSettingsPolicies` in `ArchiveRetention`; Stage 7 uses the scoped routes for settings UI, and existing unlinked delegation/provider behavior is unchanged.

## Agent memory (schema 32)

`BackendMemoryRoutes` defines the API (`memory.ts`, `BackendMemory`). Notes live in one table, `memory_notes (id, scope, subjectId, name, description, type, body, revision, author, createdAt, updatedAt)`, unique on `(scope, subjectId, name)`: `scope` is `space` with a Space ID or `personal` with a user ID, so `subjectId` has no foreign key. `author` is the actor who last wrote the note, as JSON (`{ kind: 'user' }` or `{ kind: 'agent', machineId, ownerUserId, chatId?, runId? }`, like task comments). Limits are `MEMORY_LIMITS`: a kebab-case name up to 64 characters other than the route segments in `MEMORY_RESERVED_NAMES` (`summary`, `import`), a one-line description up to 200, a body up to 20000 and 200 notes per scope.

The same routes serve both scopes, under `P` = `/v1/spaces/:space/memory` or `/v1/memory`:

| Route | What |
| --- | --- |
| `GET P` | `{ notes }` without bodies, by type in the order `user, feedback, project, reference`, then name |
| `GET P/:note` | One note with its body; `:note` is the note's ID or its name |
| `POST P` | Creates a note at revision 1; a taken name is `409`, a scope at the limit `400` |
| `PATCH P/:note` | Changes some of `name, description, type, body`; a stale `expectedRevision` or a taken name is `409`. The revision grows by one and the writer becomes the author |
| `DELETE P/:note` | `{ noteId }` |
| `POST P/import` | `{ notes }` copied in for Space sync or the first move of personal notes: names already present, repeated names and notes past the limit are skipped and listed in `skipped`, never overwritten. The body may be as large as a Space import |
| `GET /v1/memory/summary` | Client only: the caller's personal count and the count of every Space they reach |

Space notes follow task access: whoever reaches the Space reads them (an owner's worker as well), and they are deleted with it. Personal notes belong to one user: a client reads and writes its own; a worker acts for its owner while that account is enabled and reaches the Space. The server administrator's credential has no memory. Memory writes do not advance the Space task revision, so they never refresh task boards. Accounts are not deleted on a backend today; a future deletion path removes the notes of its subject (`DELETE FROM memory_notes WHERE scope=… AND "subjectId"=…`), as `store/deleteSpace.ts` does for a Space.

## Native chats and Space provisioning

All chats on enrolled machines live in the machine daemon's native SQLite database and flow through `BackendDaemonTunnel` (`/v1/machines/:id/daemon/v1/*`) using the same `Command`, `/v1/events`, `/v1/interactive`, `/v1/projects/:id/*`, `/v1/terminals*`, `/v1/servers*`, and `/v1/worktree-removal*` endpoints as local Desktop workspaces. The backend keeps only `machine_chats` metadata for shared-task attribution, claim binding, and remote chat opening (`BackendTaskRoutes` in `packages/protocol/src/backend.ts`).

- **Space provisioning (`POST /v1/machines/:id/spaces/:space/ensure`).** Before starting a chat on a remote machine that has not linked the Space yet, the backend authorizes the owner's workspace and Space access, runs any Team GitHub App `clone` leases over the ephemeral Git channel when `gitIdentities[folderId] === 'team'` on `github.com`, and sends a `space-ensure` control message over the authenticated workspace tunnel WebSocket (not a durable `WorkerOps` request) to `WorkerSpaceEnsurer` (`apps/daemon/src/backend/worker/spaceEnsure.ts`). For the machine's owner the folders with a repository first get their places as when the Space is opened there (`WorkerSpaceFolders.placeForRun`, see Places), so a run works in the checkout that is on the disk and clones only when there is none; a run of anybody else uses linked folders only. The owner's own Personal Space (`personal` in the message) works in the personal project of that machine: its folders without a repository become the project's folder of the same name or its main one, and a machine whose personal project belongs to another Space gives it a managed folder. Any other Space needs a mapping for a folder without a repository. Provisioning and Team clones are serialized per Space, prepare every Space folder via `WorkspaceProvisioner` (recording `folder_links` for provisioned checkouts), create or link the daemon project idempotently, and return the resolved `projectId`.
- **Folders.** A Space's portable folders (`POST /v1/spaces/:space/folders`): a Git remote URL (no credentials in it), or a plain folder each machine maps locally (`worker/cli.ts map-folder BACKEND SPACE FOLDER /abs/path`). A mapping also reuses an existing local clone of a Git folder.
- **Places (`POST /v1/backend-worker/space-folders/place`).** Opening a Space on a machine gives each of its folders a place there (`WorkerSpaceFolders.place`): the last used free checkout of its repository found on the disk, else an empty folder in the projects folder. The home folder is walked once for a folder that is not found (until the daemon restarts, the repository changes or the Space is set up here again); later calls read only what it found and the folders this machine knows. It never clones or deletes files, moves only an empty folder it made itself, and leaves out a folder the user removed from the Space on that machine. `ProjectFolderInfo.setup` says what a folder still needs: its repository cloned, or its files located. A checkout that disappears from the disk is one to clone again, in the same path: the app places the Space once more when a folder is gone, and the sync of local folders leaves the repository address of a gone folder in the Space as it is. A checkout another Space works in is only offered. While a repository is cloned into a folder, no agent, terminal or server starts there (`reserveClone`), and a clone is refused where an agent works. Git clones into a folder of its own inside (`cloneThrough`) and the files move out when it is done, so a clone that fails deletes nothing else.
- **Actor isolation.** Every daemon chat, fork, thread, side chat, and workflow chat records its owner identity (`ownerBackendId`, `ownerUserId`). Native events, interactive streams, snapshots, files, terminals, servers, and worktree removals filter on this actor to match the machine owner's identity.
- **Branch prefixes, archive retention, and uploads.** Resolved Space settings (`worker/settings.ts`) supply the default worktree branch prefix and archive retention policy directly on the worker (`ArchiveRetention`). File and screenshot uploads use native daemon multipart/file routes over the tunnel rather than inline backend storage.
- **Worktree origin cleanup.** Deleting an origin branch alongside worktree removal uses `POST /v1/worker/github/delete-origin` and `WorkerOriginRendezvous`, authorized against the native removal journal and workspace actor.

## People and invitations (v12)

An Organization administrator manages its people through the browser session boundary:
`GET /auth/members?teamId=`, `POST /auth/members` with `{teamId,userId,membership}`
(the membership is `{role,spaceAccess,spaceIds?}` or `null` to remove). The list carries each
person's verified email (`null` without one); only an administrator can read it. Existing native
membership routes and initial CLI provisioning remain available. An Organization administrator
cannot add an arbitrary backend account by ID; an account joins through its own invitation acceptance.

`POST /auth/invitations` takes `{teamId,role,spaceAccess,spaceIds?,expiresIn?}` and
returns metadata and a bearer `token` once. `expiresIn` is milliseconds, from one minute
to seven days, default one day. Admin implies All Spaces; selected Space IDs must belong
to that Organization. `GET /auth/invitations?teamId=` lists metadata only, including
accepted, revoked and expired records. `POST /auth/invitations/revoke` takes `{teamId,id}`.
These routes require session cookie, origin proof and CSRF for writes. No email delivery is required.

Send the token privately in a fragment `#invite=TOKEN` of the backend web root. The browser
removes it from navigation immediately and keeps it only in memory. Same-origin JSON
`POST /auth/invitations/inspect` takes `{token}` and reveals the intended Organization,
role and scope, with no account directory. The person explicitly accepts as their signed-in
account using `POST /auth/invitations/accept` with `{token}` and session/proof/CSRF.
Alternatively `POST /auth/invitations/register` takes `{token,name,login,password}` to
create an individual backend account, its password and membership atomically; then sign in.
Registration uses the same login/password rules as setup, Argon2id and a persisted global
limit of 30 attempts per minute before hashing. Each peer (an IPv4 address or an IPv6 /64) gets only a part of such
server-wide limits: 15 registrations, 15 desktop sign-in starts and 20 logins per minute, and an IPv6 /48 gets 20, 30 and 40.
Several unrelated addresses can still use up a server-wide limit together, so this raises the cost of that and the host's
own protection (`infra/ansible`) handles the rest. Invitation registration does not assert an email identity. Optional public registration uses verified email or a configured social identity. An occupied login returns a generic conflict, never an account ID or Organization.

Acceptance is one-use under a SQLite immediate transaction. Concurrent registration has one
winner, and the losing transaction creates no account. Existing membership returns conflict
without changing role or scope. One account may independently accept links for several
Organizations. Removing one membership preserves the account, its other memberships,
credentials and historical attribution; access checks immediately apply the remaining grants.
Invitation issuance, acceptance, revocation and observed expiry are audited with IDs and
scope, never tokens; expired records transition when an administrator lists or revokes invitations.
Schema 12 adds only the invitation table and indexes, with a private recoverable v11 backup
before transactional migration. Older binaries refuse schema 12. No execution operation is added.

## Shared Space lifecycle

Organization administrators create, rename, move and delete their shared Spaces. `DELETE /v1/spaces/:id` (`POST /auth/spaces/delete` in the browser) erases the Space with everything the backend keeps for it, in one write (`store/deleteSpace.ts`): tasks with their history, comments and attachments, labels, statuses, folders, AI profiles, memory notes, settings, GitHub grants, machine chats and requests, the memberships and invitations that name it. The files of its attachments go after the commit. Only the audit event `space.deleted` stays. A Personal Space is refused with `409`. There is no restore: the app asks for the Space's name first. A new table that names a Space or a task needs a line in that file; `backend-space-delete.test.ts` fails until it has one.

Machines keep their own chats, folders and files. A deleted Space answers `404` where a lost access answers `403`, and only that, confirmed by the same `backendId`, makes a machine drop its link and caches (`worker/deletedSpaces.ts`): every ten minutes, and when the app asks with `POST /v1/backend-worker/links/verify`. The project goes on there as a local Space, without tasks and sharing.

Each person has an order of their own for the Spaces they reach. `PUT /v1/space-order` (`{ spaceIds, onlyIfUnset? }`, members only) saves it (`store/spaceOrder.ts`, a row of `scoped_settings`): the named Spaces change places among themselves and the others stay. `GET /v1/spaces` answers in that order, with a `position` on each Space once there is one. A Space the person makes goes to the end; one that others made follows the placed ones, by name. With `onlyIfUnset` a device offers the order it had before accounts kept one: the Spaces it names come first, and nothing changes once there is an order.

Schema 13 added an archive timestamp to Spaces. Archiving is gone and the column is unused: a Space archived by an earlier version is an ordinary one again.

### Shared worker trust and lifecycle

Agents on a shared machine act under the worker's OS account. Organization membership
and Space grants control Clowdy access; they do not isolate members at the OS level.
Share only dedicated or disposable team environments, such as containers, without
personal credentials or production access.

Invitation acceptance requires the issuer to remain an active Organization administrator.
Server-administrator invitations retain server authority. Schema 14 preserves existing
invitation records and recovers issuer identity from their issuance audit entries; pending
invitations without verifiable provenance must be reissued. Existing memberships are unchanged.
Re-pairing within one account preserves machine identity. After removal, pairing with a
different account creates a fresh identity and leaves the former account's history attached
to its original machine record. Pairing requires an active account.

### Devices for automations (v53)

Cloud starts the work of an Organization's automations on its devices as the Automations account, or as the only member of a Personal organization. `automationDevices/` holds all of it, and `BackendAutomationDevices` is what the rest of Cloud calls:

- `actor(machineId, spaceId)` says who a run acts as, and throws when it may not run there now: the device belongs to the Organization, is open to automations and has remote access, its owner is active, and the account reaches the Space. Nothing keeps this answer. It is made again for every start, request and open stream.
- `readiness({ teamId, machineId, spaceId?, agents? })` says whether a device is ready, or what is missing and who can put it right. Cloud decides what it knows, and the device answers the rest without changing anything. The answer is a closed list of reasons with names of agents, folders and logins, and a field nobody decided to send is refused. `automation_device_checks` keeps the last one for a device that is away.
- `start({ machineId, spaceId, startId, prompt, ... })` prepares the Space and starts one chat. The same `startId` makes one chat and sends one message.

**Who opens such a chat.** It belongs to the account, so the ordinary way into a device never shows it, not even to the owner of the device. People with access to the Space open it at `/v1/machines/:machine/spaces/:space/automations/daemon/v1/*`, which acts as the account in that one Space. `packages/protocol/src/automationDevices.ts` lists the operations and the fields of each command it may carry: read, write, answer and cancel, with the changes, Outputs and images of these chats. Cloud checks the list first, and the device checks it again (`worker/automationAccess.ts`), since it has the chats. Ordinary chats and the account's chats of other Spaces fail the daemon's own rule that a chat is shown to its owner in a project the caller sees. Live sockets, terminals and files are not in the list.

Cloud itself has no credential for this. Its connection is an object of the process, and the device learns only that the request is from Cloud or a member. Devices below workspace contract revision 12 are refused, because they would read such a request as one of an ordinary member.

`GET /v1/organizations/:team/automation-devices` and `GET /v1/spaces/:space/automation-devices` answer an administrator. An agent asks the second one with `clowdy automation devices`, for the owner of its chat.

## Public account lifecycle (v15–16)

The account policy is explicit: token-only native access, closed invitation-based browser accounts (hosted default), or public registration. Public registration is opt-in and bound to the configured external HTTPS origin. Registration verifies mailbox ownership before choosing a password; recovery revokes browser and Desktop sessions. Verified public users may create their own Organizations and join other Organizations only through invitations. Existing username and CLI accounts are preserved. Google and GitHub sign-in stores provider identities separately from verified email; linking requires an authenticated account and explicit consent. Provider sign-in does not approve Desktop authorization. See the [server configuration](../../server/README.md#public-account-registration).
