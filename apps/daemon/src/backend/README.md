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

Use a dedicated directory, separate from `CLOWDY_DATA_DIR`. The process generates a default user and personal team, saves their credentials and an administrative credential in `local-credentials.json` (0600), and publishes its listening port in `endpoint.json`. Treat the directory as secret. Additional user credentials are printed once by `user-create`; distribute them privately. The database stores only credential hashes. The CLI authenticates over HTTP; it does not open the database. Client exit does not stop the backend process.

The backend binds only to `127.0.0.1`; it rejects browser Origins and non-loopback Host headers. Non-loopback deployment and explicit worker pairing belong to the machine transport stage; this foundation cannot be exposed by setting a host environment variable. No universal password, provider runtime, execution filesystem access, or old database import is present.

Every request requires `Authorization: Bearer TOKEN` and `x-clowdy-backend-protocol: 1`. See `BackendRoutes` in `packages/protocol/src/backend.ts`. Administrative credentials provision users, teams and memberships. Client credentials can create/read Spaces and list eligible users only in their current teams. A team membership change takes effect on the next operation. Worker principals confer no client or administrative authority. Team admin is a persisted membership role; only the local backend administrator provisions membership in this stage.

## Tasks (Stage 2)

The backend owns canonical tasks per Space: numbering (`<prefix>-<n>`, prefix from the Space name), statuses, parent tree (8 levels) and dependencies without cycles, labels, comments, references to logical folders (`{ folderId, path }`, path relative), assignee, claims and machine-qualified work locations. Routes are `BackendTaskRoutes` in `packages/protocol/src/backend.ts`. Every write raises the Space's `revision`; a client re-reads the board when `GET /v1/spaces/:space/revision` changes.

- **Members** (client credentials) of the Space's team read and write tasks. An assignee must be a current member of that team; removing a member revokes both access and eligibility. `expectedRevision` on `PATCH` makes an update a compare-and-set (`409 conflict` when the task moved on).
- **Workers** (machine credentials) act for the machine's owner in Spaces the administrator granted, while the owner stays a member. They name the execution in `x-clowdy-chat` and `x-clowdy-run`; rows they write record `{ kind: 'agent', machineId, ownerUserId, chatId, runId }`.
- **Claims** are durable intent: `pending` on claim, then `accepted`, `failed` with a reason, or `released`, settled only by the claiming machine. A partial unique index allows one live (`pending`/`accepted`) claim per task, so concurrent claims from any number of processes produce one winner and `409` for the rest. A failed or released claim frees the task.

```sh
bun src/backend/admin.ts machine-create 'Laptop' USER_ID   # prints the worker credential once
bun src/backend/admin.ts machine-grant MACHINE_ID SPACE_ID
bun src/backend/admin.ts machine-revoke MACHINE_ID SPACE_ID
```

An execution daemon links a local project to a backend Space through `CLOWDY_BACKEND_LINKS`, an absolute path to a private JSON list of `{ projectId, url, token, spaceId }` (`url` is `http://127.0.0.1:<port>`, `token` the worker credential). For a linked project the agent task tools (`clowdy task ...` and MCP `task_*`) call the backend with the run's chat and run IDs, and the daemon refuses its local `task.*` commands for that project, so there is one writable store. An unreadable links file fails the tool setup rather than falling back to local tasks. Stage 3 replaces the file and the administrator-issued machine credential with persistent machine memberships and pairing.

Not moved yet: archive, delete, task start (`task.start` and chat creation from a task), the chat task list, external (Linear) sync and comment edit/delete stay local features of unlinked projects. The desktop does not read backend boards yet: Stage 7 points the renderer's task board and task commands at the Space's backend routes above with the member's client credential and polls `revision` (no push stream exists yet).

Later stages compose `BackendStore` and its separate database for tasks, machine grants, transcripts and settings. Existing execution services remain in the execution daemon until their stages replace the callers. The desktop's automatic launch of both roles belongs to Stage 7.
