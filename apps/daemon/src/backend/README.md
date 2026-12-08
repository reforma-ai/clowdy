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

Later stages compose `BackendStore` and its separate database for tasks, machine grants, transcripts and settings. Existing execution services remain in the execution daemon until their stages replace the callers. The desktop's automatic launch of both roles belongs to Stage 7.
