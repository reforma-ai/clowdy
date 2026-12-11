# Interface and product copy review (CLO-682 Stage 7)

Candidate `0e3df14e0` on `clowdy/dev`, macOS, Bun 1.4.4. Review only: no source edit, no commit, no live server, no real host or credential, no full suite, no restart of the user's app.

## Method

- Isolated Vite dev server for the renderer on port 5391 (own dependency cache in `/tmp`), stopped afterwards. The user's own `vite build --watch` was left alone.
- `apps/desktop/scripts/screenshot.ts` (hidden Electron, own temp profile) on `?fixtures=static`, which uses the in-memory `fixtureBackends` bridge. SSH and identity states the fixture does not have (SSH connected, signed out, credential refused, host key changed) were injected through `backends.apply([...])` in a page eval. Eligible machines were produced by wrapping the fixture bridge's `GET /v1/machines`.
- Screenshots are in `/tmp/clo692ui/shots/` (not in the repo): `backends.png`, `backends-ssh.png`, `add-https.png`, `add-ssh.png`, `machines.png`, `machines-b.png`, `machines-c.png`, `shared.png`, `shared-new.png`, `shared-menu.png`, `shared-ok.png`.
- Read the source of `BackendsPage`, `BackendDialog`, `MachinesPage`, `PairMachine`, `MachineRow`, `MachinePicker`, `SharedChatStart`, `remoteView` copy, and the main-process checks they depend on (`main/backends/service.ts`, `ssh.ts`).

## Result

No blocking defect in routing or identity states. Two concrete defects (D1, D2), one wrong-for-installed-machines instruction (D3), and several UX gaps. Nothing here changes authorization.

## Defects

| ID | Where | Defect | Evidence | Suggested fix |
| --- | --- | --- | --- | --- |
| D1 | Settings > Backends, Edit SSH backend (`BackendDialog.tsx`, `RenameBackendForm`) | Saving any edit of an SSH backend, a rename included, requires pasting the member credential again. The field is empty, has no description saying it is required, and the failure only appears after Save as `Enter the member credential` (`main/backends/service.ts:263`: the token is checked before anything else, and the form sends `token: ''`). A rename for HTTPS backends does not need it. | Source: `RenameBackendForm` calls `bridge.addRemote({... token ...})` for SSH with `token` initially `''`. Screenshot: not captured (needs a dialog open on an SSH row; code path is unambiguous). | Rename only: send a name-only update for SSH too, or label the field `Member credential (required to save)` and say why. |
| D2 | Backends row for an SSH backend that is `Signed out` | The only recovery is the pencil icon, and the row says nothing about it. Browser sign-in is correctly absent for SSH (`needsSignIn && !ssh`), so there is no Sign in button, no Retry, and `Manage backend` is disabled with its reason only in a tooltip. `Signed out` has no `detail`. Same for `Credential refused` on SSH: detail says `The backend refused the credential` but not that the fix is Edit with a new credential. | `backends-ssh.png`: Lab backend row shows `Signed out` with only a greyed `Manage backend`, edit and remove. | Give signed-out/refused SSH rows a detail such as `Edit to enter a member credential`, or an `Enter credential` button that opens the edit form. |
| D3 | Machines > Add a machine > Pair command (`backendsView.ts` `pairCommand`) | The command shown is `bun src/backend/worker/cli.ts pair <url> <code> '<name>'`, a repository-relative developer command. A machine set up with the Linux server package has no source tree; its documented command is `clowdy-server machine pair <backend-url> <code> 'name' [--ca cert.pem]` (`apps/daemon/server/README.md:74`). The command a user copies fails on any installed machine. The local-backend CA hint also says `--ca /path/to/ca.pem` while the field shows `--ca ca.pem` for pinned CAs. | `machines-b.png`, `machines-c.png`. | Show `clowdy-server machine pair ...` (optionally with the dev form as secondary text). Keep the placeholder `<name>` unquoted so a copy-edit is not needed. |

## UX gaps (not defects)

1. **Transport toggle** in Add backend: a single secondary button reading `Transport: HTTPS` or `Transport: SSH` states the current mode and does not look like a choice. A segmented control (HTTPS, SSH) would be clearer. `add-https.png`, `add-ssh.png`.
2. **SSH Add form field order and wording:** `URL` in SSH mode is the address on the remote host (the edit form says `Remote backend URL`; the add form does not). `Name` says `Defaults to the address`, which for SSH is `127.0.0.1:8443`, not the host. The Certificate authority field is shown for SSH although the origin is `http`. The fingerprint field has no placeholder or example.
3. **First SSH connection** is a two-pass flow: Add backend with the fingerprint empty fails with a red error carrying the fingerprint (`Verify the SSH host fingerprint independently, then enter it to confirm: SHA256:...`, `ssh.ts:75`), and the member credential must already be filled before the first pass because it is checked first. It works, but a fingerprint that is information is styled as a failure and the form does not offer to fill the field from it.
4. **Machines page connection cards** for non-connected backends all say `<Status>. Retry or sign in in Settings > Backends`, including `Signed out` (no Retry exists) and any SSH backend (no Sign in exists). `in in` reads badly. `machines.png`.
5. **Backend name as a suffix** on hosted machine rows (`Organization: Design team, Linux, last seen 3 hours ago, Design team`) reads as a repeated attribute when the backend and the organization have the same name. Consider a prefix label or separate line.
6. **Shared new-chat form with no usable machine** shows only disabled rows with reasons (`Can't run shared chats`, `Offline`) and a bare `Choose a machine` line that repeats the pill. There is no pointer to Settings > Machines or to adding the machine to the Space. `shared-new.png`, `shared-menu.png`.
7. **Local Space picker group headers** read `Personal (This computer)`, `Design team (Hosted name)`: the backend name in parentheses can be confused with the owner. Not captured visually (needs a project in the fixture); read from `MachinePicker.tsx`.
8. **SSH rows** show `http://127.0.0.1:8443 via SSH build-host`. Understandable with `via SSH`, but the remote loopback address looks like the local backend's address (`http://127.0.0.1:4777`).

## Verified as working (visual or fixture)

- Backends: local row has no remove or sign-out; hosted and SSH rows show status chips, `as <user>`, `via SSH <host>`; unreachable and refused states show red detail and Retry; SSH `Manage backend` is disabled; signed-out HTTPS rows offer Sign in (code). `backends.png`, `backends-ssh.png`.
- Add backend (HTTPS): browser sign-in is the default, with `Use a member credential instead`; credential and SSH modes list the right fields. `add-https.png`, `add-ssh.png`.
- Machines: personal and organization machines are labelled, offline shows `last seen`, SSH backends say enrollment is unavailable over SSH and disable Add this computer, local network enrollment is explained, pairing code shows expiry and the single-use note. `machines-b.png`, `machines-c.png`.
- Shared Space: an offline machine gives `Read-only: Build box is offline`; the new-chat form starts with no machine for a non-local choice; machines that are offline or unable to run shared chats are disabled with reasons; an eligible machine is selectable. `shared.png`, `shared-new.png`, `shared-menu.png`, `shared-ok.png`.
- Direct: no Direct add or incoming-access UI exists; the retired window copy (`remoteView.ts:79`) says the saved connection is preserved and SSH remains; SSH installation entries remain (EnvironmentsPage appears in Machines; in the fixture it says `Remote environments are unavailable` because the fixture has no remote bridge).
- UI copy rules: phrases end without periods in the screens reviewed; two-sentence text keeps periods. No middle dots found.

## Checks

| Check | Result |
| --- | --- |
| `bun run test src/renderer/features/backends src/renderer/features/chats/MachinePicker.test.tsx src/renderer/features/remote` (from `apps/desktop`) | exit 0, 21 files, 304 tests passed |
| `bun scripts/screenshot.ts` runs (11 captures) | exit 0 each; page warning from MobX strict mode (`UiStore.windowFitsHalf`) only, in the fixture page |
| Shared Space captures | exit 1 from the harness: `Encountered two children with the same key chat_1` (3 page errors). The fixture has one `chat_1`; not traced, possibly a fixture list read twice. Unverified as a product defect. |

## Not validated

- A running installed app, packaged build, Windows, native OpenSSH, any real or second host, real providers, a real worker or paired machine, a non-owner Space grant refusal.
- Linked local project views (rail Shared chats, picker in a project) were not captured: the static fixture has no project link. Covered only by the Stage 3 fixtures and code reading.
- Sign-in waiting states, the Add backend dialog's failure states and toasts, Remove and Sign out confirmations, and the Edit SSH dialog were read, not captured.
- Dark theme, narrow windows, keyboard and screen-reader behaviour.
- Contrast and spacing were judged by eye from light-theme captures only.
