# Stage 2 browser authentication checks

CLO-678, 2026-12-08. Base revision `bff4f4a0b16b9d9d731dd6ccb519db68ab3c3547`.
Shared isolated checkout `/Users/bionic/Clowdy/workspaces/clowdy/Y0MYAFGD/clowdy`.
All changes remain uncommitted for parent integration and independent review.

## Scope and navigation contract

Changed only the six web files listed below and this report. No dependencies changed;
package.json adds the focused test script. Generated ignored icon output using the
existing icons build prerequisite, without changing icon sources.

Desktop opens `/?desktop=<transaction ID>&state=<state>`. Never include the poll
secret or a credential. The page retains the transaction across login but requires
an explicit Authorize desktop press. Cancel dismisses the local request and removes
both query parameters; it cannot cancel the backend transaction because the browser
has no poll secret. The native client must cancel or let it expire.

Setup and recovery use `/#setup=<one-use token>`. The page captures the token in
memory and removes the complete fragment with history.replaceState before rendering.
Successful setup consumes and clears it, then requires separate sign-in. Cancel
clears it locally. Reloading after removal requires reopening the administrator link.
No public signup, invitation acceptance, Organization administration or native /v1 calls.

All fetches use same-origin mode and credentials, no-store and redirect rejection.
Browser-managed Origin/Fetch Metadata are left intact. Session writes use the latest
CSRF returned by login/session refresh. Requests time out after 15 seconds; mutations
are not automatically replayed. A cross-tab CSRF denial asks for Refresh session
and explicit retry. Duplicate concurrent actions are gated. Revoking all access
requires a second confirmation. All IDs and backend data render through React text;
backend error bodies are discarded in favor of safe local messages. Existing CSP,
HTML and static serving configuration were not changed.

## Commands and observed results

From repository root unless otherwise specified:

- `bun run --cwd apps/web typecheck`: initially exit 1, missing generated @clowdy/icons/14
- `bun run --cwd apps/web build`: initially exit 1 for the same missing icon output
- `bun run --cwd packages/icons build`: exit 0, built existing 10 packs / 652 icons
- `bun run --cwd apps/web typecheck`: exit 0 after generating icons
- `bun run --cwd apps/web build`: exit 0; warning for the 506.88 kB JS chunk
- `bun run --cwd apps/web lint`: exit 0
- `bunx biome check apps/web`: final exit 0, 13 files
- In apps/web, `bun run typecheck`: final exit 0
- In apps/web, `bun run test`: final exit 0, two files / nine tests
- `git diff --check`: exit 0

An initial Vitest invocation from repository root with the web config found no
files (exit 1); running within apps/web resolves the intended test root. One
intermediate attempt to append tests used a repository-relative path while already
inside apps/web and failed before writing; it was corrected and the final tests
above include the intended cases. No earlier compound command status is used as
proof of its individual steps.

Observed in happy-dom components: authenticated account and hostile account ID
render as text with no injected image; desktop consent sends no write until the
button press, then sends exact transaction/state/consent and current CSRF;
logout, individual browser-session revocation, individual desktop credential
revocation and confirmed revoke-all target their dedicated endpoints. Boundary
tests check immediate fragment removal preserving root query routing, rejection of
incomplete desktop navigation, same-origin/CSRF request options and error-body secrecy.
No existing web test suite existed; these tests establish the browser auth boundary
and use the existing desktop Vitest Babel configuration for shared components.
Tests were added after implementation; no test-first red/green claim is made.

## Limits and integration work

Self-inspected only; independent review belongs to parent. Login and setup form
submission, expired/reused recovery links, network timeout, cancellation and
cross-tab refresh behavior have implementation but no interactive end-to-end proof.
No disposable real-browser smoke was run; the component harness is happy-dom and
does not establish Chromium layout, native validation, cookie handling, Origin,
Fetch Metadata, port isolation or CSP enforcement. Parent should exercise those
against a disposable real backend before Stage 2 acceptance. No running app,
real account/database, external host or full suite was used.

The backend returns only account/backend IDs and session IDs (no display names
or current session ID), so the page displays those identifiers and cannot label
which listed browser session is current. Revoking the current session is detected
by the follow-up session refresh. No endpoint expansion was needed.

Concurrent uncommitted backend/protocol authentication and desktop sign-in work
was present during checks and remains outside this slice. Build/typecheck prove
the web package at these file hashes, not the parent’s later integrated state.

## Tested web source hashes (SHA-256)

- `apps/web/src/App.tsx`: `72f83b2d9c8b75c27154e4f3e630d2a516bed00e6edaf841e8b3c34ec88faffe`
- `apps/web/src/auth.ts`: `c9a007d577c38bb383d07935ebd8eed0798118d3815f139a74a5df65ef3529ca`
- `apps/web/src/App.test.tsx`: `f0000ec71eff366920b079cfe4483992242e77f7202a1dc134452236901593f6`
- `apps/web/src/auth.test.ts`: `018a88de3e720247f7e962fac78f4fbe2fbeb0acabf4df50f23a5704dd765f86`
- `apps/web/vitest.config.ts`: `4c557c5076adb7ea0cc62a9c70eeff80cb773300f2e4fc6b3620b92cbe9510e6`
- `apps/web/package.json`: `d866fb6999429971c016da607eb405796ddcef86a8d565ebbdac1f753a31b616`
