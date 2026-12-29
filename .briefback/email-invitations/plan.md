# Email invitations

Feature `CLO-1091` · [Research](research/index.md)

Use the configured backend mailer for invitations with a recipient address. Keep the token in a URL fragment, remove it from browser history on entry, and require a matching verified address whether the invitation is opened from email or from Clowdy. Let a signed-out recipient sign in or register with a code sent to that address. Preserve shareable links for email-less invitations and manual delivery if a server has no mailer or cannot send.

## Verified recipient and delivery

`CLO-1093` · This chat and worktree.

- [x] Apply the same verified-address check to both acceptance methods and limit legacy username signup to untargeted invitations.
- [x] Use existing mail and signup routes. Check invitation validity during signup and send invitation mail after commit.
- [x] Verify captured delivery, wrong-account rejection, signed-out registration and existing invitation behavior through the backend APIs.

## Sender and recipient UI

`CLO-1092` · Depends on the backend contract. This chat and worktree.

- [x] Send directly from the shared organization dialog and report the result.
- [x] Show the invited email, offer a clear account switch when needed, and keep the invitation active through sign-in and verified registration.
- [x] Run the affected web and Settings tests and inspect desktop and compact states. Deliver on the current branch.


## Verification

- Backend invitation and public auth suites passed 38 tests. They cover captured email on both issuance routes, unauthenticated and wrong-account refusal, registration with a code on a closed backend, and single-use acceptance.
- Web suites passed 71 tests across app, auth, workspace and invitation views. The targeted account-switch run passed again after the final UI changes. Settings passed 19 tests. Web, daemon and app type checks, the web production build, scoped Biome and the diff check passed.
- Electron against an isolated backend verified email entry and send confirmation, recipient sign-in and signup, and wrong-account recovery at 1260px light and 390px light/dark. The captured email matched the address entered in Settings. The compact sender's field insets were 22px on both sides. Production SMTP and live OAuth providers were outside these checks.
- Independent review identified slow mail, validation order and recovery issues. Delivery now returns a copyable link before client timeout, signup checks the recipient before reserving attempts and again before creating an account, and the UI offers recovery from both missing account data and an existing account on the code screen.
