# UI acceptance fixes (CLO-704 under CLO-682)

Fixes for `ui-acceptance.md` D1 to D3, the duplicate key it saw in the Shared Space fixture, and the small copy gaps. Base `0e3df14e0` on `clowdy/dev`, changes uncommitted in the worktree (17 files under `apps/desktop`, `git diff | shasum -a 256` starts `aac2ad7ae23d5234` at the time of the checks). macOS, Bun 1.4.4. No live host, no real credential, no restart of the user's app.

## What changed

| Item | Change | Files |
| --- | --- | --- |
| D1 | Editing an SSH backend no longer needs the credential again. A name-only change calls `rename`, which contacts nothing and works while the backend is unreachable. An edit with the credential left empty keeps the saved one in main, but only when the address, the certificate authority and the SSH target (host, user, port, identity file) are the ones it was saved for and the connection is not quarantined after an identity mismatch; otherwise main refuses with `Enter the member credential to connect to a changed host or address` before any tunnel opens or anything is sent. The backend and account identity check still runs on every edit. The form says when the credential may stay empty and why it is required (`Required when the host or address changes`, `Required: the backend refused the saved credential`, `Required: no credential is saved on this computer`) and checks it before Save sends anything | `main/backends/service.ts` (`#sameTarget`, `#savedToken`), `renderer/features/backends/BackendDialog.tsx` |
| D2 | An SSH row that is signed out or whose credential was refused has an `Enter credential` button that opens the edit form with the focus in the credential field; signed-out SSH rows say `Enter a member credential to connect`. Browser sign-in stays absent for SSH. The pencil is named `Edit <name>` for SSH | `BackendsPage.tsx`, `backendsView.ts` (`needsCredential`, signed-out detail) |
| D3 | The pair command is `clowdy-server machine pair <url> <code>` (with `--ca ca.pem` for a pinned CA), labelled `Pair command for a Linux server`; the machine takes its host name, so nothing needs editing before it runs. A note says where it runs and that a computer with the app uses Add this computer; the source form (`bun src/backend/worker/cli.ts pair ...`, in `apps/daemon`) is a second field. The CA hint uses the same `ca.pem` name | `backendsView.ts` (`pairCommand`), `PairMachine.tsx` |
| Duplicate key | Production defect, not the fixture: in `SharedHistory.tsx` the transcript (`StreamView`) and the reply box (`SharedChatReply`) of the open chat were siblings with the same key `chat.id`, so every open shared chat logged `Encountered two children with the same key`. They now have distinct keys | `SharedHistory.tsx` |
| Transport | `Transport: HTTPS` button replaced by a labelled HTTPS / SSH toggle group (`Connect with`) | `BackendDialog.tsx` |
| Address and name | SSH: the URL field is `Backend address on the SSH host` with a line saying it is the loopback address on that host (edit form uses the same label); the name defaults to the SSH host, not `127.0.0.1:8443`; the certificate authority field is hidden and not sent for SSH; the fingerprint field has a `SHA256:…` placeholder. Machines page headers of SSH backends add `via SSH <host>` | `BackendDialog.tsx`, `MachinesPage.tsx` |
| Trust confirmation | The first-contact fingerprint answer is shown as neutral status, not as a red error, in the add and edit forms. It is matched through one shared constant (`SSH_FINGERPRINT_PROMPT` in `shared/backends.ts`, used by `main/backends/ssh.ts`). The fingerprint is never filled in for the person: independent verification stays explicit. The field description says how the step works | `shared/backends.ts`, `main/backends/ssh.ts`, `BackendDialog.tsx` |
| Unavailable next step | Machines page cards for backends that are not connected say the step that fits (`Enter a member credential in Settings > Backends` for SSH, `Sign in from Settings > Backends`, `Retry from Settings > Backends`) instead of `Retry or sign in in Settings > Backends`. The shared new-chat form with only unusable machines says `No machine can run this chat now. Bring one online, or add one to this Space in Settings > Machines.` | `backendsView.ts` (`connectionNextStep`), `MachinesPage.tsx`, `SharedChatStart.tsx` |
| Backend names | Machine rows no longer repeat the backend name as a trailing attribute (the section heading already names it); picker group headers read `Design team on Hosted name` and `Personal on this computer` instead of a name in parentheses | `MachineRow.tsx`, `chats/MachinePicker.tsx` |

Not changed: the first SSH add still asks for the credential before the fingerprint pass, because the form checks it first (UX gap 3, second half). Reordering main's checks would be safe (no credential leaves before identity) but was left out to keep the change narrow.

## Checks (from `apps/desktop`)

| Check | Result |
| --- | --- |
| `bunx vitest run src/renderer/features/backends src/renderer/features/chats/MachinePicker.test.tsx src/main/backends src/renderer/features/remote` | exit 0, 28 files, 478 tests passed (after the review fixes) |
| `bun run typecheck` | exit 0 |
| `git diff --name-only --relative \| xargs bunx biome check` | exit 0, 17 files, no fixes |
| New tests | `main/backends/ssh.test.ts`: empty-credential edit reuses the saved one for the same target and is refused, with nothing sent, for another host, address or SSH user; refused after an identity mismatch; refused when none is saved. `BackendsPage.test.tsx` (Edit SSH backend): rename without credential and no backend call; fingerprint-only edit leaves the credential to main; changed host asks for the credential before sending; Enter credential on signed-out and refused rows. `backendsView.test.ts`: next steps and pair command forms. `MachinesPage.test.tsx`: server and source commands, no `<name>` placeholder |
| Duplicate key regression | `SharedHistory.test.tsx` asserts no `same key` console error. With the old keys restored it failed with `Encountered two children with the same key`; with the fix it passes |
| Independent review | A separate reviewer read the diff: no bypass of the reuse rule found (both sides normalized by `checkBackendSsh`, IPC rejects unknown keys, quarantine honoured, unreadable secret fails safe, edit runs inside `#exclusive`). It fixed two small defects: a misplaced doc comment in `MachinePicker.tsx` and the fingerprint answer shown as an error in the edit form |

## Visual fixtures

Isolated Vite on port 5392 with its own cache in `/tmp/clo704ui/vitecache`, stopped afterwards; `scripts/screenshot.ts` on `?fixtures=static`, light theme. SSH and identity states injected through `backends.apply([...])` as in `ui-acceptance.md`. Each capture also returned the page text through `--eval`, which is what was checked (the images were not opened). Captures in `/tmp/clo704ui/shots/` (outside the repository).

| Capture | Exit | Seen |
| --- | --- | --- |
| `backends-ssh.png` | 0 | Lab (signed out): `Enter a member credential to connect`, buttons Enter credential, Edit, Remove, no Sign in. Staging (refused): Enter credential, Sign out, Retry. Offsite (unreachable): Retry, no Enter credential |
| `edit-ssh-credential.png` | 0 | Enter credential opens `Edit SSH backend` with the focus in `Member credential` and `Required: no credential is saved on this computer` |
| `add-ssh.png` | 0 | `Connect with` HTTPS / SSH, SSH selected; `Defaults to the SSH host`; `Backend address on the SSH host`; no Certificate authority field |
| `machines.png` | 0 | Not-connected cards with the matching next step; pair command `clowdy-server machine pair https://backend.example:8443 K7QX-92MD` with the source form below; machine rows without the trailing backend name. Taken before `via SSH <host>` was added to the Machines headers (that line is covered by typecheck and lint only) |
| `shared.png`, `shared-new.png` | 0 | Both Spaces open their chat with no page error (the review's run exited 1 with the duplicate key); new chat with only unusable machines shows the new message |

## Not validated

- A running installed app, a packaged build, Windows, native OpenSSH and a real or second host: the reuse rule is covered by the SSH service tests with a fake runner only.
- Dark theme, narrow windows, screen readers; the screenshots were checked through page text, not by eye.
- The full test suite (left to the parent per the brief).
