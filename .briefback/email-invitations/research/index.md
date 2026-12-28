# Email invitations research

- Task `CLO-1091`. Both browser and native Settings issue invitations. They pass the recipient address to `BackendInvitations`, which previously used it only to surface in-app invitations and accepted the token for any signed-in account.
- `apps/daemon/src/backend/invitations.ts` owns issuance and both acceptance paths. Its target storage already holds the normalized address. Hosted mail and code-based verification already exist in `publicAccounts`; native API handlers support post-commit actions.
- `apps/web/src/auth.ts` reads the URL fragment and removes it from history. `InvitationAccept.tsx` has the signed-out flow. `Signup.tsx` already handles a mailed code and starts a browser session after verification.
- Reforma shows the expected email on the invitation flow and prefills sign-in. Use Clowdy's AuthCard, Signup and shared settings dialog primitives for these states.
- Check authorization through both token and in-app ID, capture a local delivery, verify code-based signup on a closed backend, and inspect the invitation and Settings states at desktop and compact widths.
