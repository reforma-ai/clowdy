# Actual main adapter to enrolled native daemon integration

2026-12-11, macOS, Bun 1.4.4. Revision `2892ab5a5333c6d72f92d5c0c4a61ec40addc0df` plus concurrent uncommitted work. This check closes the earlier gap between separate main-adapter fixtures and real backend terminal tests. It imports and instantiates the actual `WorkspaceConnection`, not a copy of its transport.

## Scope and setup

New test: `apps/daemon/test/backend-real-adapter.test.ts`. New evidence: this file. No production source edits, commits, PRs, running-app restart, live host or full suite.

The existing `backend-workspace-fixture.ts` starts a temporary SQLite backend, temporary native daemon and temporary enrolled machine using the normal pairing flow. `openFolder` supplies disposable native projects/folders. The real main adapter opens its own authenticated workspace session against that backend, listens on its actual independent loopback address and proxies through the actual backend/worker/native terminal services. Tests use that adapter address and independent local bearer or native terminal token subprotocol, with `Origin: app://clowdy`. There is no transport mock and no new general harness. The existing fixture's unused direct owner session remains open alongside the adapter session and is cleaned up with the fixture.

Two cases run the same flow: normal authenticated machine owner, then a team member explicitly granted full workspace access. Backend credentials come from the adapter's main-only resolver. Cleanup closes client sockets and event readers, stops the adapter, stops the disposable daemons and deletes temporary data folders using existing hooks.

The test runs the desktop main module under Bun's Node compatibility layer, including its actual `node:http` server/client and `ws` WebSocket implementation. The test's native client uses Bun WebSocket with its supported third header-options argument, explicitly typed because shared DOM types omit that Bun extension. This is suitable as a focused Bun daemon integration suite; it requires no Electron process and introduces no new dependency.

## Observed flow

For both owner and granted member:

- Actual adapter snapshot returns 200 and equals the native daemon snapshot
- Native file read returns the fixture bytes and exact native version header through the adapter
- Conditional file write succeeds and changes the actual temporary file; reread returns the changed bytes and new version; write with stale version returns 409
- SSE events return the native event-stream type and deliver creation of another native project through the actual adapter
- Terminal creation via actual adapter HTTP starts a native running shell in the selected project's folder
- Local terminal WebSocket negotiates `clowdy.terminal.v1` using the adapter's independent token; the first text frame is the authoritative native screen
- A native resize message sets 91 columns and 29 rows
- User-typed binary input runs ordinary printf commands: appends `once` to `adapter-input.txt` in the temporary folder and prints `adapter-output`; output arrives as binary bytes and the real file contains exactly one line
- Client disconnect and reconnect attach to the same shell; the new first screen contains the output and resized dimensions; the fixture file still contains one line, showing input was not replayed
- Owner credential revocation, or member workspace grant revocation, closes the terminal WebSocket and SSE reader; the native terminal remains running
- Explicit adapter stop finishes, clears its address and returns status to idle

## Checks

Run from `apps/daemon`:

```sh
clowdy with-lock tests -- bun test test/backend-real-adapter.test.ts --timeout 30000
```

First run: **exit 0, 2 passed, 67 assertions, 5.31 seconds**. Typecheck then identified two test-only typing issues (nullable header matcher and Bun's third WebSocket argument). These were corrected without changing the flow. Final rerun is recorded below.

`bun run typecheck` after the typing corrections: **exit 1**, the same 18 previously recorded baseline errors in `browser-electron.test.ts`, `interactive-execution-diagnostics.test.ts` and imported desktop renderer types. No errors in the new integration test or adapter. Scoped `bunx biome check --write apps/daemon/test/backend-real-adapter.test.ts`: exit 0. `git diff --check`: exit 0.

A final rerun was initially refused by the shared test lock while another agent ran desktop checks. The lock was not bypassed.

## Tested sources and concurrent work

The actual adapter and core backend terminal files match the previously checked implementation:

```text
c19e6455632d64b255d7e55d11e4e714f05a11b94de88a6abcb6caa74feef7ea  apps/desktop/src/main/backends/workspaceConnection.ts
b8c181a2bf4dd06410f117015a69729831d7053e4dda0b221415699f4f9bfc18  apps/daemon/src/backend/workspace/terminal.ts
965c80506c246d86ea96e09f439fdd3d48783c35c403d2119388e8d9b7db8833  apps/daemon/src/backend/workspace/sessions.ts
c7593f669f266b5921c1abb7c82bb7d9e1d66942e6ee94e0803b1b014cc37be7  apps/daemon/src/backend/server.ts
119a55184602e03455ee1374bf0df688fc164412ba6d7f5c72726663e135738f  apps/daemon/src/daemon.ts
6e6df1a322357c1490a2030436f238b80136f04653c04067af24e9f00ea36578  packages/protocol/src/backendWorkspace.ts
19dc83c3163d3412c80323a4ee10a2c486869d9cd428e6dda2903991c056496f  apps/daemon/test/backend-real-adapter.test.ts
```

The daemon composition and protocol files include concurrent workspace-action changes; the main adapter and core terminal hashes match the prior evidence. Other concurrent edits include native HTTP routes, workspace operation tests, main remote selection/lifecycle, shared remote contracts, renderer machine/environment selection, parent plan and their evidence/review documents. None was changed by this verification thread. These results describe the working tree at check time, not a pristine checkout of the named revision.

## Limits

No actual Electron renderer/TerminalView, packaged application, Windows, TLS link or live remote network was used. This verifies the actual main adapter end to end under Bun, rather than Electron's Node runtime. Sustained congestion, extreme screen sizes and automatic renewal across a full 30-second lease are covered only by earlier focused tests or remain untested. Stop is observed after revocation; stop with an active terminal was covered by the adapter fixture suite, not separately repeated here. No provider/model or agent workflow was invoked. Independent parent review remains required; `CLO-759` remains In progress.

Final rerun after test typing corrections: **exit 0, 2 passed, 67 assertions, 5.31 seconds**, same focused command. Final scoped Biome check (without writes) and `git diff --check`: exit 0. During the rerun HEAD advanced concurrently to `d27404d4dd330cf279e3b56b90484cea2fe8381b`; the adapter, daemon composition, protocol and integration-test fingerprints still match the table above. No product files were edited by this check.
