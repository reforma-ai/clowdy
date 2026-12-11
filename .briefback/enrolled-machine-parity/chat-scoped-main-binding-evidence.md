# Routed chat main binding bridge evidence

Implemented on 2026-12-11. Assignment base: `a31fcff79`; shared checkout advanced concurrently to `3ca42f77e7fe2025ffe9bd5eb30a38081e88919e` during checks. Changes remain uncommitted. Concurrent backend/protocol work landed while implementing; renderer Files/Terminal/side-panel work was left alone.

## Renderer contract

`window.desktop.routedWorkspace` exposes:

- `open(requestId, selection)`: requestId is a unique ID for this selection attempt; selection is exactly `{connectionId, backendId, accountId, spaceId, chatId, machineId}`
- `close(requestId)`: closes only that request if still selected in the calling window; late closes cannot stop a newer request with a different ID
- `onStatus(listener)`: subscribes to request-correlated terminal unavailable/cancellation events and returns an unsubscribe function

An open returns `{requestId, status: 'connected', address: {url, token}, binding}` only after canonical validation and a successful negotiated binding request. Otherwise it returns `{requestId, status}` with `cancelled`, `offline`, `revoked`, `pending`, `not_ready` or `missing`. The ready binding contains the actual worker project/chat/folder/workspace. No backend token or backend connection target is returned. The address token authenticates only the existing local workspace adapter.

Consumers must use a new request ID for each selection attempt and ignore obsolete results/events. Offline or revoked adapters are closed, with no local fallback. Reopening requires an explicit new open request; this bridge does not automatically reconnect or replay writes. No connecting event is emitted. Main owns one context per WebContents, so two windows can open independent adapters. Main does not change the window daemon, switch environments or reload the window.

## Validation and lifecycle

Both IPC calls use the existing trusted top-level sender/frame assertion before validating input. Selection parsing refuses extra fields, so renderer-supplied local IDs, URLs and scope fields are not accepted. Main checks the canonical saved backend/account, verifies machine authority through `selectWorkspace`, verifies the expected tuple against the authenticated visible chat list, and opens an independent WorkspaceContext requiring negotiated `chat-binding`. The resolver is requested through that adapter at `GET /v1/spaces/:spaceId/chats/:chatId/binding`. Main validates and picks binding fields before returning them, dropping unexpected response fields.

Per-window identity checks after awaits prevent stale results from publishing after replacement. A replacement synchronously aborts binding fetches and stops the previous context. Main-frame navigation/reload, renderer process loss and WebContents destruction do the same. Connection-wide credential invalidation closes every affected window context. Offline/revoked adapter status withdraws the adapter and reports a request-correlated event. Binding fetch timeout is ten seconds; session cleanup retains BackendService/WorkspaceConnection bounds.

## Verification

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/workspaceService.test.ts src/main/backends/ipc.test.ts src/main/ipc.test.ts`: exit 0, 99 tests passed across three suites, 8.67 seconds
- `bun run --cwd apps/desktop typecheck`: exit 0, including scripts, after final code/test changes
- `bun run --cwd apps/desktop lint`: exit 0; four existing informational regex escape findings in unrelated browser-observation fixture
- `git diff --check`: exit 0

New scenarios extend the closest existing WorkspaceService real-HTTP fixture rather than introducing a mocked backend service. They cover canonical binding field filtering, different accounts, hidden/missing chats, two windows with distinct adapter addresses, navigation and destruction closing listeners, stale identity resolution, late close isolation, account invalidation, backend offline and refusal, untrusted IPC, and malformed binding rejection. Electron WebContents events are simulated with EventEmitter; backend and loopback adapter calls are real HTTP. Existing main IPC tests check trusted sender/frame behavior. Self-review checked generation boundaries, status/address exposure, navigation hooks and canonical identity checks; no independent reviewer was used.

No full suite, live host, live Electron, app restart, commit or PR was run. Actual combined worker-binding acceptance remains for parent integration. The full-machine grant remains required; this does not introduce limited chat-only authorization. Renderer navigation and panels are not modified by this slice.

## Tested files (SHA-256)

- `apps/desktop/src/main/backends/routedWorkspace.ts`: `f4674ce4d0a22d799c37449d97d3e23174437f61a335e4187f4a28bff1e76e46`
- `apps/desktop/src/main/backends/workspaceService.test.ts`: `7b4a5e03cb3fd97a9014507d975f0b4ae3ec614311820599fd6d493ab74708bc`
- `apps/desktop/src/shared/routedWorkspace.ts`: `fdb8d94e109a588c4211b4f2712d9fac574a9310441204a6045a18d743fbac29`
- `apps/desktop/src/shared/bridge.ts`: `449412eb85c96afa1f90331e7791be556fae4cb36d0defbd07d8e1062a9da1ee`
- `apps/desktop/src/preload/index.ts`: `315c3ca1b1343e91321b9500f9501afe88404e3488c37be9071371b59594043f`
- `apps/desktop/src/main/ipc.ts`: `a72b3da7fd7bc050bbedff488537568dee2b197de3e0163d5f0478501371f1c6`
- `apps/desktop/src/main/index.ts`: `8678ba7c2588368e3557130663b53f15b431e97d6c4bf5ae8266f663918d52e9`
