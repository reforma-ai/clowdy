# Clowdy Collaboration Backend Bruno Collection

Open `apps/daemon/bruno` in [Bruno](https://www.usebruno.com/) to inspect and test the Clowdy Collaboration Backend API (`apps/daemon/src/backend/`).

## Environments

- **Local** (`environments/Local.bru`): defaults to `http://127.0.0.1:8787`. Replace the port with the running `port` from `$CLOWDY_BACKEND_DATA_DIR/endpoint.json`.
- **Cloud** (`environments/Cloud.bru`): defaults to `https://cloud.clowdy.app`.

## Authentication

- **Native `/v1/*` routes** inherit `Authorization: Bearer {{token}}` and `x-clowdy-backend-protocol: 1` from `collection.bru`.
  - `token` can be a `client` credential (member token), a `worker` credential (from `POST /v1/pair`), or the local `admin` token from `local-credentials.json` (accepted from local loopback/host peers without proxy headers).
  - Do not send a browser `Origin` header on native `/v1/*` requests unless the backend enables browser auth and `Origin` matches the allowed origin.
- **Browser `/auth/*` routes** use `auth: none` at the folder level and rely on `Origin`, `Content-Type: application/json`, `Cookie`, `x-clowdy-proof`, and `x-clowdy-csrf` (except `POST /auth/desktop/start|poll|cancel`, which use `x-clowdy-backend-protocol: 1` without `Origin`).

## WebSocket Endpoints (Not Represented as HTTP Requests)

- `GET /v1/worker/connect` — Worker control WebSocket (`Authorization: Bearer <workerToken>`, `x-clowdy-backend-protocol: 1`).
- `GET /v1/workspace-worker/connect` — Worker workspace tunnel WebSocket (`Authorization: Bearer <workerToken>`, `x-clowdy-backend-protocol: 1`).
- `GET /v1/interactive` — Backend interactive multiplexer WebSocket (`Sec-WebSocket-Protocol: clowdy.interactive.v1`, client bearer).
- `GET /v1/machines/:id/daemon/v1/interactive`, `terminals/:id/stream`, `projects/:id/fs/watch-socket` — Tunneled daemon WebSockets.
