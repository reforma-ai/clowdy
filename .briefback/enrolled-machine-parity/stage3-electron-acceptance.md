# Stage 3 Electron acceptance: enrolled machine activation (`CLO-760`)

**Result: Failed as built.** On revision `2a403a301`, clicking Open workspace switches the window to the enrolled machine, but the workspace never loads: the window shows only the selection banner and an empty body (phase `unreachable`). The cause is one line in main (below). With that line patched in a disposable copy of the built bundle, the rest of the flow works.

## Revision and environment

- Revision `2a403a301` (branch `kachurun/enrolled-activation-acceptance`), clean tree; no source edited, nothing committed.
- macOS arm64, Bun 1.4.4, Electron 45.2.1. The Electron binary was copied read-only from the main checkout's `node_modules/electron/dist` into this worktree's ignored `node_modules` (no download).
- Run 1: `./clowdy dev --user-data-dir=<scratch>/ud --remote-debugging-port=9731` (dev build, real main, preload and renderer). Run 2 (patched): the same Electron started directly on the same `dist/` with the same scratch folders.
- Scratch root `/tmp/clowdy-acc-760`: `CLOWDY_DATA_DIR` (and its `-backend` folder via `CLOWDY_BACKEND_DATA_DIR`), projects, personal and workspaces folders, `CLOWDY_ENGINE=fake`. Driven over CDP (`/tmp/clowdy-acc-760/tools/page.ts`: real mouse and keyboard events, screenshots).
- Setup:
  - The app started its own local daemon and local backend (loopback only, no sign-in).
  - Local fixture: project `LOCAL-PROJECT` (folder `fx-local`, `marker.txt` = `LOCAL-FIXTURE-DATA original`) on the app's daemon.
  - Remote fixture: a second native daemon (scratch data folder `data2`, port 47731) with project `REMOTE-PROJECT` (folder `fx-remote`, `marker.txt` = `REMOTE-FIXTURE-DATA original`), paired to the app's local backend with the worker CLI as the signed-in owner, named "Remote fixture machine".
  - After the dev run restarted the backend on a new port the worker had to be paired again (same machine identity kept).
- The live app and daemon were not touched (live daemon pid 50085 still running at the end; all scratch processes stopped).
- Not stubs: Electron main, preload, IPC, renderer, `BackendService`, `RemoteService`, loopback adapter, real backend and real native daemons. Stubbed or substituted: the "remote" machine is a second daemon on the same Mac over loopback (`hostname` output is identical; the distinguishing facts are the project, folder path and file content). No TLS, no Linux worker, no packaged build.

## Defects

1. **Blocker: every enrolled request is refused, so the workspace never loads.** The adapter's preflight answer in `apps/desktop/src/main/backends/workspaceConnection.ts` (`#serve`, the `OPTIONS` branch, about line 295) allows only `authorization, content-type, if-match, if-none-match, last-event-id`. The renderer's HTTP transport sends `x-clowdy-protocol` on every request (`apps/desktop/src/renderer/daemon/httpTransport.ts:165`), so the preflight gets 403 (`PreflightMissingAllowOriginHeader`), `GET /v1/snapshot`, `/v1/browser-settings` and `/v1/backend-worker` fail with `net::ERR_FAILED`, and the root store reports `phase: unreachable`, `loadError: Failed to fetch`. Reproduce: pair any second machine, Settings > Machines > Open workspace. `curl -X OPTIONS` with `Access-Control-Request-Headers: authorization` returns 204; adding `x-clowdy-protocol` returns 403. The existing fixture tests use raw `fetch` without that header, so they never saw it. The proxy does not forward the header (it sets its own `x-clowdy-backend-protocol`), so allowing it in the preflight list should be enough; add a preflight test with the renderer's real header set. Verified by patching only the built `dist/main/index.cjs` of this worktree (the one list), not the source.
2. **Revoked access is shown as offline.** After the machine was removed on the backend, the banner reads "The enrolled machine is offline" with Reconnecting (the title falls back to the generic "Enrolled machine"), and the adapter answers 503. It never says access was removed. The plan asks to show offline and removed access separately. There is no local fallback, but the stale `REMOTE-PROJECT` data stays on screen under the banner.
3. **Unpair is blocked while an enrolled machine is selected.** In Settings > Machines > machine sheet > Unpair, the confirmation shows "Can't tell whether this machine is this computer; try again once the daemon answers", and the section shows "Couldn't ask the daemon which backends this computer is a machine of", because those calls now go to the enrolled machine. The user must first choose Use This Mac. At least the message should say so.
4. **Stale sharing copy.** The machine sheet still says "Remote workspace connections are not available yet" next to a working Open workspace.
5. Minor: after the first Open machines click, the dialog took several seconds to appear in one run; not reproduced, not investigated.

## Observed results

Screenshots are in `stage3-electron-acceptance/` beside this file. Results 1 to 3 are on the unpatched build, 4 to 11 on the patched copy.

1. Boot: real window, preload exposes `window.desktop.remote`, `daemon` (mode `local`). Settings > Machines lists This Mac, This computer (local backend and user), the network enrollment recovery text (`s1-machines.png`) and, after pairing, "Remote fixture machine" Online, Personal, macOS, with Open workspace and a sharing button (`s3-row.png`). Sharing and recovery layout is readable at 1440 CSS px with no overlap, but a stale Add machine dialog stayed under the machine sheet in one capture (`s4-settings.png`; it was a synthetic click closing it, not reproduced with real mouse events).
2. Open workspace (owner) unpatched: window reloads; preload reports `mode: enrolled-http-sse`, the loopback adapter URL and the exact selection tuple; the body is empty except the banner "Remote fixture machine, Selected enrolled workspace: Connected" with Use This Mac and Open machines (`s5-opened.png`). A direct `fetch` of `/v1/snapshot` with only `Authorization` returned 200 with `REMOTE-PROJECT`, so the adapter, address and credentials were right and only the renderer's preflight failed (defect 1).
3. Use This Mac from that state: window reloads on the local daemon (port 55204), projects `Personal` and `LOCAL-PROJECT`, `enrolled` cleared (`s6-local-again.png`).
4. Patched, Open workspace: title bar "Remote fixture machine Connected", project `REMOTE-PROJECT` (folder `fx-remote`), not `LOCAL-PROJECT` (`s7-remote-open.png`). The new chat composer names the machine.
5. File read: Files panel shows `marker.txt`; the editor shows `REMOTE-FIXTURE-DATA original`.
6. File write: typed text at the end and saved with Cmd+S. On disk `fx-remote/marker.txt` became `REMOTE-FIXTURE-DATA original` plus a newline and ` EDITED-VIA-REMOTE-UI`; `fx-local/marker.txt` unchanged.
7. Terminal: the existing Terminal tab opened a shell in `/private/tmp/clowdy-acc-760/fx-remote`; `echo TERM-REMOTE-$((6*7)) > term-proof.txt; cat term-proof.txt` printed `TERM-REMOTE-42` and the file exists only under `fx-remote` (`s10-term.png`).
8. Reload: `location.reload()` came back on the same machine, mode `enrolled-http-sse`, `REMOTE-PROJECT`.
9. Offline: stopped the remote daemon. Within about 25 s: title "Reconnecting", "Activity unavailable", banner "Remote fixture machine: The enrolled machine is offline" with Open machines (`s11-offline.png`); the window stayed on the enrolled selection, never showed local data. Restarting that daemon returned it to Connected within 40 s without user action.
10. Selected row: Settings > Machines shows the "Selected workspace" chip on the machine and the "Use This Mac" strip at the top (`s12-machines-selected.png`). Unpair from here: see defect 3 (`s14-revoked.png`).
11. Revoked: removed the machine through the backend API (`DELETE /v1/machines/<id>`). Adapter went 503 within 20 s, banner as defect 2, no local fallback (`s15-revoked.png`); Use This Mac returned to `LOCAL-PROJECT` on the local daemon (`s16-back-local.png`).

## Not checked

- Explicitly granted member and scoped member in Electron (the app is signed in only as the local owner; a second account needs a second backend sign-in). Covered earlier only by backend and adapter tests.
- The enrolled row for this computer's own daemon ("kachurun-macbook-pro", also offering Open workspace) was seen, not opened.
- Revoking a grant while a member works; worker restart under a running terminal beyond the reconnect above (terminal output after reconnect and an input while offline were not examined); file watch, search, uploads, Git and preview servers (Stage 4).
- Provider usage chips in the title bar (36%, 73% and so on) appeared in the scratch instance; they come from the app's own usage reading and were not inspected, so whether that reads the user's real provider credentials is unknown. No chat or agent run was started.
- Packaged build, Windows, Linux worker, TLS or HTTPS, a different host. The dev run downloaded the speech runtime (`sherpa-onnx` from the npm registry), which `./clowdy dev` does on its own.
- No full suite, no commit, no pull request. `CLO-760` stays open.

## Parent fixes after acceptance

The source adapter now allows the renderer's shared protocol header in its existing origin and route checks. When renewal loses a session, opening a new session distinguishes a missing machine (404) from an offline worker (409). Terminal access failure removes the enrolled daemon address and reloads the selected window without falling back to local data. The outdated sharing sentence was removed.

Focused desktop checks: workspaceConnection, remote/service and MachinesPage, 107 tests passed; desktop typecheck and scoped Biome passed. The isolated Electron build has not yet been retested. The unpair and local identity issue remains open. Original screenshots remain in the isolated acceptance worktree.
