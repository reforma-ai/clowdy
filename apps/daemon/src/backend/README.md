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

## Desktop local backend network access

Desktop starts its backend in local mode (`CLOWDY_BACKEND_LOCAL=1`), with the same data folder and loopback HTTP endpoint as before. It ignores the hosted backend's bind and TLS environment variables. Without `network.json` in that backend data folder, no network listener opens.

To let another machine connect, create `network.json` in the private backend data folder:

```json
{
    "enabled": true,
    "hostname": "0.0.0.0",
    "port": 8443,
    "url": "https://my-machine.example:8443",
    "certFile": "/absolute/private/cert-chain.pem",
    "keyFile": "/absolute/private/key.pem"
}
```

`hostname` is the IP address to bind (or `localhost`); `0.0.0.0` binds every IPv4 interface and `::` every IPv6 interface. `url` is the HTTPS origin other machines use, with the same port. The certificate must be current, match that URL's host and have the matching private key. Use a certificate from a trusted authority, or explicitly supply its CA through the existing backend connection and worker enrollment settings. Clients still verify the certificate and host; the server does not distribute trust automatically. Keep the key private and choose an address reachable by the other machine; Clowdy does not configure DNS, routing or firewalls.

Settings take effect on the next backend process start, not when the file is saved or Desktop reconnects to an already running backend. After stopping that backend, start it again through Desktop or run `CLOWDY_BACKEND_LOCAL=1 CLOWDY_BACKEND_DATA_DIR=/absolute/private/backend bun src/backend/main.ts`. Never open a second process on the same data folder. `endpoint.json` continues to advertise the loopback `url` for Desktop and the local worker; its optional `networkUrl` advertises the additional listener only after both listeners bind successfully.

Remote enrollment uses the existing member-issued, single-use pairing codes and revocable worker credentials. The TLS listener shares the local listener's account, Space and machine checks and live worker connections. It does not grant administrative access or access to execution files.

Invalid settings, unreadable or mismatched TLS files and bind failures refuse startup and release the backend lock. To recover or return to private operation, stop the backend, remove `network.json` or set it to `{"enabled": false}`, and start the backend again. Its identity, credentials, Spaces and history stay in the same data folder. Renew certificates by replacing their files and starting the backend again; enrollment credentials and grants remain unchanged.

The schema version is `PRAGMA user_version` (13). At startup, v9 through v12 upgrade through each subsequent schema to v13. Each step takes a private, compatible backup beside the database (`backend.v9-<time>-<suffix>.sqlite`, `backend.v10-<time>-<suffix>.sqlite`, `backend.v11-<time>-<suffix>.sqlite` or `backend.v12-<time>-<suffix>.sqlite`) and runs in a transaction. An unsupported schema is refused. Recovery requires a compatible backup, a stopped backend and preservation of the current database first; changes made after the backup are not in the restored database. See the server README for package recovery.

Every native API request requires `Authorization: Bearer TOKEN` and `x-clowdy-backend-protocol: 1`. See `BackendRoutes` in `packages/protocol/src/backend.ts`. Worker principals confer no client or administrative authority.

## Organizations and Space access (v10)

An account (`users`) belongs to the backend; an Organization (stored as `teams`, IDs unchanged) holds Spaces and memberships, and one account can belong to several. `access.ts` is the one policy every service asks:

- **Roles and scope.** A membership is `admin` or `member`. Administrators and members with **All Spaces** reach every Space of the Organization, later ones included; a member with **Selected Spaces** reaches only the Spaces granted to the membership (`membership_spaces`) and does not see the others in `GET /v1/spaces`. The Organization's people list (`GET /v1/users?teamId=`) shows an administrator every active member, and anyone else only themself and the people who share at least one of their Spaces. Existing v9 memberships keep All Spaces.
- **Who changes what.** The server's administrative credential (`local-credentials.json`, the CLI) provisions accounts and Organizations (`org-create`, alias `team-create`, needs the first administrator and adds it in the same write), adds memberships, disables accounts and resets credentials. An Organization administrator changes the role and scope of existing members of that Organization, removes them, makes its shared Spaces, manages its AI profiles, policy and GitHub grants, and reads its audit log; adding people uses scoped invitations (below). Every Organization keeps an active administrator: a demotion, removal or disablement that would leave none is a `409`, checked inside the write lock, so concurrent changes cannot both pass.
- **Space access everywhere.** Task, comment, label, archive, folder, chat, settings, AI profile, assignee and GitHub routes check access to that exact Space. Assignees and the Space's people list hold only those who reach it; an existing assignment stays when its person loses access, and re-sending it keeps it. A worker acts only where its owner still reaches the Space; a machine grant never widens access. An administrator reads no private chat of someone else.
- **Chat visibility.** A chat is `private` (its creator's) or `team` (every member who reaches the Space reads it), independent of the backend and the machine it runs on. The API default stays `team` for existing clients; Desktop creates `private` chats unless the member picks Team. Only the creator turns a private chat into a team chat (`POST /v1/spaces/:space/chats/:chat/share`), earlier history included, and never back. `GET /v1/spaces/:space/tasks/:task/chats` lists the chats linked to a task or holding its claim: a chat the caller reads comes with its ID, title and machine; another member's private chat comes only as its creator, state, run status and whether it holds the claim. The machine that runs a chat still executes its content, so a private chat on another member's machine is visible to that machine's owner through the worker.
- **Local chats on shared tasks.** An ordinary local chat of a linked project (not a routed backend chat) records its work on a task with `POST /v1/spaces/:space/tasks/:task/local-chats` (worker credential, the local chat in `x-clowdy-chat`), through `task_link` or `task_create`. The backend keeps metadata only: task, machine, owner, local chat ID and run status, never a title, message or transcript. Status follows through the worker's transcript channel as `{ kind: 'status' }` for `local:<localChatId>`; any other entry for such an ID is dropped. Members see it as a private chat with its creator and status; only the creator gets the machine and local chat ID to open it on that machine. A local chat holds no claim, and a record disappears from reads when its machine no longer acts in the Space for its owner. Desktop also starts a private routed chat from a shared task through `POST /v1/spaces/:space/chats` with `taskId`.
- **Revocation.** Removing a membership or narrowing its scope takes effect on the next request. The user's machines lose their grants for the Spaces taken away and their live claims there are released, and the Space revisions move so clients read again. The desktop drops a Space's board and people when the backend refuses it.
- **Disablement and recovery.** A disabled account's member credentials stop at once and it reaches no Organization. Its machines stop as well: their worker credentials are refused, their connections close, nobody else can use them and no pairing code is made for the account. Its history, memberships and machine Space grants stay for when it is enabled; full workspace grants it held or gave on its machines are deleted for good. A machine whose owner lost a Space no longer writes transcript into that Space's chats. `credential-reset` revokes every member credential of the account and prints a new one once. Browser sign-in, passwords and setup/recovery links are available through the separate authentication service (see [account setup](../../server/README.md#account-setup-and-desktop-sign-in)).
- **Audit.** Organization creation, membership changes and removals, account creation, disablement, enablement, credential resets and the upgrade are kept in `audit_events` with the acting principal (`GET /v1/audit`). Account events name the account's Organizations, so their administrators see them too. No credential is recorded.

## Tasks (Stage 2)

The backend owns canonical tasks per Space: numbering (`<prefix>-<n>`, prefix from the Space name), statuses, parent tree (8 levels) and dependencies without cycles, labels, comments, references to logical folders (`{ folderId, path }`, path relative), assignee, claims and machine-qualified work locations. Routes are `BackendTaskRoutes` in `packages/protocol/src/backend.ts`. Every write raises the Space's `revision`; a client re-reads the board when `GET /v1/spaces/:space/revision` changes.

- **Members** (client credentials) of the Space's team read and write tasks. A task can be assigned to a current team member or an active AI member of its Space. Removing a team member revokes both access and eligibility. `expectedRevision` on `PATCH` makes an update a compare-and-set (`409 conflict` when the task moved on).
- **Workers** (machine credentials) act for the machine's owner in Spaces the administrator granted, while the owner stays a member. They name the execution in `x-clowdy-chat` and `x-clowdy-run`; rows they write record `{ kind: 'agent', machineId, ownerUserId, chatId, runId }`.
- **Claims** are durable intent, bound to an exact execution: a worker claim names (`x-clowdy-chat`) a backend chat of the Space pinned to that machine, or it is `403`; a done or canceled task is a `409` (also when accepting a pending claim). `pending` on claim, then `accepted`, `failed` with a reason, or `released`, settled only by the claiming machine. A partial unique index allows one live (`pending`/`accepted`) claim per task, so concurrent claims from any number of processes produce one winner and `409` for the rest. A failed or released claim frees the task.

An execution daemon links a local project to a backend Space in its worker store (Machines below: `cli.ts link`). For a linked project the agent task tools (`clowdy task ...` and MCP `task_*`) call the backend with the machine's membership credential and the run's chat and run IDs, and the daemon refuses its local `task.*` commands for that project, so there is one writable store. An unreadable worker store fails the tool setup rather than falling back to local tasks.

Task start and chat creation from a task live in the chat routes (Chats below). The rest of the task features have backend routes in `BackendTaskRoutes`:

- **AI members.** `GET /v1/spaces/:space/ai-members` lists the Space's named profiles. Organization administrators save one with `POST` to the same route (`{ id, name, role, instructions, archived? }`); members read and assign them. The id stays the same when the profile is edited or archived. `GET .../assignees` includes human members and AI profiles; the latter have `kind: "ai"` and `archived: true` when archived. `assigneeUserId` accepts either kind of member id. Archived profiles remain visible on existing tasks but cannot receive new assignments. Profiles have no credentials, membership privileges or execution lifecycle; assignment does not start a run. The two profile and assignment tables are created alongside the existing backend v9 data.
- **Archive.** `POST .../tasks/:task/archive` (`{ cancel? }`) archives the task with the tasks inside it that are on the board, as one batch with one `archivedAt`. A live claim refuses it (`409`), except one held by the calling worker's own chat, which the archive releases. An open task refuses it (`400`) unless `cancel` moves it to Canceled in the same write. `POST .../unarchive` restores the batch and is refused while the parent is archived. Archived tasks leave the board (`GET .../tasks`); `GET /v1/spaces/:space/archive?limit=&after=` pages them, latest batch first, and `task.archivedAt` marks them in detail reads. An archived task takes no claim, no chat link and no new children. Members and granted workers archive and restore.
- **Delete.** `DELETE .../tasks/:task`, members only, `409` while claimed. Dependents lose the dependency, the tasks inside move to its parent, and its comments, labels, references, locations, claims and chat links go with it.
- **Comments.** `PATCH` and `DELETE .../tasks/:task/comments/:comment`. Only the author edits (the same member, or an agent on the same machine), which sets `editedAt`; the author or a team admin deletes.
- **Labels.** `POST /v1/spaces/:space/labels`, `PATCH` and `DELETE .../labels/:label`, members only. Names are unique per Space regardless of case; `color` is one of `TASK_LABEL_COLORS`, the next one when absent. Deleting takes the label off every task. Task writes still create a missing label by name.
- **Locations.** `PATCH .../tasks/:task/locations/:location` (`{ path?, prUrl? }`, `prUrl: null` clears) by the worker of the location's machine.
- **Chat task list.** `POST /v1/spaces/:space/chats/:chat/tasks` links a task (archived and canceled ones are refused) and `GET` lists the chat's tasks, archived ones included. A reader of the chat or the worker of the machine the chat is pinned to uses them.
- **Statuses** are the five defaults of each Space (To do, In progress, Review, Done, Canceled); there are no status routes, as the app has no status editing.
- **Linear.** The daemon has no Linear sync code, only the `external` field of local tasks. Backend tasks carry no `external` field; sync is unavailable for linked Spaces.
- **Attachments.** Backend tasks have no attachments. A linked Space's tasks refuse files with one message, "Attachments of a space's tasks are not kept on the collaboration backend yet" (`SPACE_ATTACHMENTS_REFUSAL`): the `task.attachment.*` commands, `POST` and `GET /v1/tasks/:id/attachments`, and the agent tools `task_attach`, `task_detach` and `--attach` on `task_create` and `task_update`. Nothing maps them to Linear attachments yet; that needs a backend contract for task files first.

The agent tools of a linked project cover the same features with their local names: `task_list` (`--mine` reads the chat's backend task list, `--archived` the archive), `task_get`, `task_create` (links the new task to the run's chat and says `linked: false` with the reason when the chat is not a backend chat of this machine), `task_update`, `task_comment`, `task_comments`, `task_link`, `task_archive` and `task_unarchive` (one task after another; an error names the ones already done), `task_claim`, `task_release`, `task_assignees`, `task_location_add`, `task_location_update` and `task_location_remove`. `task_attach` and `task_detach` exist so an agent gets the attachments refusal above rather than an unknown command. Agents do not delete tasks or curate labels, as before.

The daemon refuses its local `task.*` commands for a linked project, so nothing writes the local store for it. The desktop does not read backend boards yet: Stage 7 points the renderer's task board, archive, comments, labels and task commands at the routes above with the member's client credential and polls `revision` (no push stream exists yet). Until then the local snapshot of a linked project shows no tasks.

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

**Full workspace access (schema 21).** Separate from the share above: a share, a restriction list or a Space grant never gives anyone a machine's full workspace (files, terminals, Git). Its active owner always has it. The owner alone, not the server administrator, may trust one member at a time with it: `PUT /v1/machines/:id/workspace-grants/:userId` with `{ confirmation: BACKEND_WORKSPACE_CONFIRMATION }`, which the owner confirms after being told that the member's work runs as the machine's OS account and may read its files and credentials. The machine must be shared with an Organization and the member allowed on it. `DELETE` on the same path withdraws it. A grant is bound to the Organization the machine was shared with when it was made. Unsharing or moving the share, a restriction that leaves the member out, the member's or the owner's removal from that Organization, disabling either account and unpairing delete it, each with a `machine.workspace-revoked` audit row (`machine.workspace-granted` records the grant and its confirmation version). Restoring that access does not bring the grant back; only a new grant does. `workspace` in the machine view gives the caller's access (`owner`, `granted` or `none`) and, for the owner, the current grants. `BackendMachines.authorizeWorkspace` is the one check a workspace connection must call; a grant records authority, not whether a connected worker offers a workspace. Workspace sessions (schema 22) carry a finite set of native daemon requests to authorized clients: health, snapshot, the live event stream with cursor resume, and a project folder's file list, read, versioned write and watch, with the native status, content and a fixed set of headers (`apps/daemon/src/backend/workspace/`, policy in `packages/protocol/src/backendWorkspace.ts`). They never carry commands, terminals, previews or any other destination. A session lasts 30 seconds unless renewed; expiry, revocation and a worker reconnect close its streams. The desktop does not use it yet. Session invalidation persists across grant removal and account disablement even if access is subsequently restored. Credential resets and sign-outs do not end a grant.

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

## Chats (Stage 5)

Routes are `BackendChatRoutes` in `packages/protocol/src/backend.ts`; the service is `chats.ts` (tables in `chatSchema.ts`), the machine side is `worker/chats.ts`.

- **Folders.** A Space's portable folders (`POST /v1/spaces/:space/folders`): a Git remote URL (no credentials in it), or a plain folder each machine must map (`worker/cli.ts map-folder BACKEND SPACE FOLDER /abs/path`, owner configuration on the machine, never taken from a request). A mapping also reuses an existing local clone of a Git folder.
- **A chat is pinned to one machine** at creation (`POST /v1/spaces/:space/chats` with `machineId`). `team` chats are read by every member of the Space's team; `private` ones only by their creator (anyone else gets `404`). Reading needs no access to the machine and gives none: sending and cancelling also need use of the machine (owner, or a team member it is shared with and not restricted from) and the machine's grant for the Space, checked at creation and again before every delivery.
- **Routed commands.** Create, send and cancel are machine requests of the `chat` operations, which only these routes make (the generic `POST /v1/machines/:id/requests` refuses them with `403`) and whose payload the backend builds from its own records (folders, task text). Each carries the client's `commandId` (idempotent per user and chat: a retry returns the command; a retry whose content differs in anything, text, mode or files included, is `409`, and the error repeats none of it) and the acting user. Commands are delivered in the order the backend accepted them and the worker runs them one at a time per chat, so a message waits for the creation before it. A machine that is offline leaves a command `pending` (the chat routes give it an hour) and `expired` after; an accepted command that was running when the worker stopped is `failed`, never run again. `GET /v1/spaces/:space/chats/:chat` returns the commands with their states.
- **Execution on the machine.** `chat.create` provisions every Space folder (`WorkspaceProvisioner` in root mode: managed clone under `<workspaces>/backend`, or the mapped root; provisioning is serialized per Space), makes or extends a local project linked to the Space (so its agents' task tools use the backend), and creates the local chat with the daemon's own `chat.create`; worktree mode is the daemon's existing new-worktree rule (`workspace: { mode: 'new', base }`) with the branch prefix from the Space's resolved settings (`worker/settings.ts`; when the backend cannot answer, the daemon's default `clowdy`, never local settings). `chat.send` is the daemon's `chat.send` into the chat's queue and ACP run; `chat.cancel` is `run.cancel` of the orchestrator. The worker keeps backend chat to local chat links in `backend-worker.sqlite`; local IDs and paths are never reported.
- **Transcript.** The worker forwards each stream item, edit truncation and orchestrator status of a routed chat into a durable outbox (`transcript_outbox`), sends it over the worker connection and deletes a row only on `transcript-ack`; unacknowledged rows go again after every reconnect, and at start the worker queues every item of its routed chats again. The backend applies entries idempotently: an item takes the next per-chat `seq` only when its content changed, an item removed by an edit stays as a tombstone (`item: null`). `GET .../items?after=SEQ` returns rows changed after a cursor, readable while the machine is offline. The `user` item of a routed message carries `actorUserId`, accepted only for a user who routed a message to that chat.
- **Task start and link.** `taskId` on creation links the task and makes a `pending` claim bound to that machine and chat in the same transaction (an open task only; `409` while another execution holds it); it becomes `accepted` when the machine made the chat and `failed` with the reason otherwise. Without `text` the first message is the task's key, title and description. `POST .../chats/:chat/tasks` links another task without claiming it. An agent of a routed chat names the backend chat in its task tools' `x-clowdy-chat`.

- **Ordering without silent skips.** Commands of a chat reach the machine in acceptance order. A command that never reaches the machine (expired after its hour, or its sender lost the machine before delivery) fails every later pending create, send, edit or fork of that chat written before it failed, with `An earlier message of this chat was not delivered`; a later message goes out normally. Its sender may withdraw a command still `pending` (`POST .../commands/:command/withdraw`, `Withdrawn by its sender`): a withdrawal holds nothing back. Command states and errors are in `GET .../chats/:chat`.
- **Steer, files, edits, forks.** `mode: 'steer'` on a message is the daemon's steer of a running turn. `attachments` carry up to 40 KB in total inline (`BACKEND_CHAT_ATTACHMENT_BYTES`, base64; kept in the backend's request record), stored on the machine as the daemon's own uploads; anything larger is a `400` whose message starts with `unsupported:`. `POST .../edits` rewrites the chat from a message whose `actorUserId` is the caller (others `403`) with the daemon's `chat.edit`; the dropped items become tombstones. An edit that would drop a later message of someone else (or a message of someone else still on its way) is refused with `409` and the advice to fork instead. `POST .../forks` makes a new chat of the caller on the same machine with the daemon's `chat.fork` at an item of the source (`visibility` defaults to the source's; a private source forks only into a private chat); it settles like a creation, and its copied messages keep the unambiguous sender attribution snapshotted when the fork is accepted, even if the source is later edited. Edit and fork depend on the agent allowing them (`canEdit`, `canFork`), as in local chats.
- **Questions and approvals.** `POST .../chats/:chat/responses` answers an open question item (`answer`) or decides an open approval item (`decision`, one the item offers) of the chat's run, with the daemon's own `run.answer` and `run.decide` on the machine. The worker reads the item itself and refuses one that is not of a run of that very chat. Any reader allowed on the chat's machine may respond and is recorded as the command's actor; `allow_always` (Clowdy answers the same request for the rest of the run) is the machine owner's alone, checked by the backend and again by the worker. Nothing is decided without a response: an approval waits like a local one. A response is never held back by an undelivered earlier message. A chat's `mode` is `default` unless `autopilot` is asked for at creation; only `default` gives the agent `ask_user`.
- **Archive retention.** A local project linked to a Space follows the Space's resolved `archiveRetention` (`worker/settings.ts`, read at start, every 10 minutes and when a Space project is made) instead of the machine's own choice; until the policy was read once, its archived chats are kept. Retention deletes the machine's local copy; the backend history stays.

Not in this stage: files over 40 KB, browser annotations, editor or browser context, handoffs and replies on routed messages; push of transcript changes to clients (they poll `items?after=`); the desktop's use of these routes (Stage 7); a live ACP provider run through the backend (the tests use the daemon's scripted engines). Also open: answering early in the backend for an already decided question or approval (the machine refuses it, the command fails with the reason); a fork interrupted by a worker crash leaves an unlinked local chat on the machine; a routed chat reuses a local project the owner already linked to the Space; retention sweeps with Space policies read every expired archived chat without a batch limit.

## People and invitations (v12)

An Organization administrator manages its people through the browser session boundary:
`GET /auth/members?teamId=`, `POST /auth/members` with `{teamId,userId,membership}`
(the membership is `{role,spaceAccess,spaceIds?}` or `null` to remove). Existing native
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
limit of 30 attempts per minute before hashing. Invitation registration does not assert an email identity. Optional public registration uses verified email or a configured social identity. An occupied login returns a generic conflict, never an account ID or Organization.

Acceptance is one-use under a SQLite immediate transaction. Concurrent registration has one
winner, and the losing transaction creates no account. Existing membership returns conflict
without changing role or scope. One account may independently accept links for several
Organizations. Removing one membership preserves the account, its other memberships,
credentials and historical attribution; access checks immediately apply the remaining grants.
Invitation issuance, acceptance, revocation and observed expiry are audited with IDs and
scope, never tokens; expired records transition when an administrator lists or revokes invitations.
Schema 12 adds only the invitation table and indexes, with a private recoverable v11 backup
before transactional migration. Older binaries refuse schema 12. No execution operation is added.

## Shared Space lifecycle (v13)

Organization administrators create, rename, archive and restore their shared Spaces. An archived Space is omitted from the native Space directory but retains its stable ID, authorized history, settings and profiles. The browser administration directory includes permitted archived Spaces. Archive prevents new shared edits and dispatch; validated completion, claim settlement and cancellation of already-dispatched work remain available. Restore re-enables work without recreating records. Browser routes reuse the existing revisioned Organization, Space and personal settings documents. Schema 13 adds the archive timestamp.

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

## Public account lifecycle (v15–16)

The account policy is explicit: token-only native access, closed invitation-based browser accounts (hosted default), or public registration. The local Desktop backend always uses token mode. Public registration is opt-in and bound to the configured external HTTPS origin. Registration verifies mailbox ownership before choosing a password; recovery revokes browser and Desktop sessions. Verified public users may create their own Organizations and join other Organizations only through invitations. Existing username and CLI accounts are preserved. Google and GitHub sign-in stores provider identities separately from verified email; linking requires an authenticated account and explicit consent. Provider sign-in does not approve Desktop authorization. See the [server configuration](../../server/README.md#public-account-registration).
