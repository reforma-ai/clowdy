# Stage 8 backend integration boundary

CLO-648 backend slice, separate from desktop Changes and worker Git execution.

The backend owns explicit GitHub App grants per team Space and canonical
`owner/repository`. A grant names an installation, numeric repository ID and
allowed operations. An empty operation list revokes access. Replacement uses a
revision check and invalidates outstanding authorizations. Backend administrators
bind installations to teams; team administrators configure repository grants.
These declarations do not establish GitHub access: the trusted issuer must also
verify the installation's actual repository name/ID and supported permissions.

HTTP contract (ordinary backend bearer authentication and protocol header):

- `GET /v1/spaces/:space/github` returns grant metadata to authorized members/workers
- `PUT /v1/spaces/:space/github` replaces one repository grant for a team administrator
- `POST /v1/spaces/:space/github/authorizations` accepts explicit `identity: "team"`,
  `repository`, `machineId` and `operation`; returns a 60-second one-use authorization

Operations are `clone`, `fetch`, `push` and `create_pull_request`. The authorization
is not a GitHub token. It binds the requesting member, Space, repository, grant
revision, operation and execution machine. Membership, machine use, machine Space
grant and repository grant are checked when issued and redeemed, and again after
asynchronous token issuance. Concurrent redemption consumes the authorization
once. Failed execution requires a new authorization; automatic replay could repeat
writes. Expiry does not cancel an operation already started.

`BackendGitHub.execute` is an in-process trusted execution hook. It receives the
worker principal, authorization, trusted issuer and operation callback. The issuer
must mint a single-repository installation token with only Contents read for
clone/fetch, Contents write for push, or Pull requests write for PR creation.
It must validate real installation/repository access, keep the App key on the
backend, sanitize its errors and dispose/revoke credentials after the callback.
The service sanitizes callback/issuer failures before returning them. No route
returns an installation token or private key.

Personal choice stays with native Git/gh and the existing optional personal App
mode. The backend rejects personal authorization requests and never stores a
personal GitHub credential. A shared machine's ambient personal credentials are
not isolated by this service; they must not be used on behalf of another member.

## Remaining execution and UI work

`GitHubInstallationIssuer` now implements the backend-only signer/issuer. It uses
RS256 App JWTs, verifies installation/app identity, requests one repository ID and
only operation permissions, verifies the token's reported repository/permissions,
checks the repository name/ID through REST, and revokes the token after use.
Local installation binding is checked again after asynchronous issuance. Failed
revocation is reported as failure even if the operation completed; do not replay
writes automatically. GitHub tokens still have their upstream expiry if revocation
fails. No reusable token is cached. Workflow-file writes and administration operations
are not granted; GitHub policy and branch protection remain authoritative.

Trusted composition can call `configuredGitHubIssuer(store)` using
`CLOWDY_BACKEND_GITHUB_APP_ID` and `CLOWDY_BACKEND_GITHUB_PRIVATE_KEY` (PEM file path).
The key file must be private on POSIX. These settings are backend deployment
configuration, never client settings or worker environment. The factory is a
composition hook; the current backend entry point has no routed Git handler to
attach it to yet. No key or real installation was configured in this worktree.

Administrative provisioning uses the existing local backend admin CLI:
`github-installation-bind <installation-id> <team-id>` or
`github-installation-revoke <installation-id>`. The corresponding admin-only route
is `POST /v1/github/installations` with `{installationId, teamId}`; `teamId: null`
revokes. Binding records explicit backend administrator trust after external
installation approval; it does not install or modify anything on GitHub.

Worker routing must carry the requesting member and operation authorization to a
trusted executor, redeem through this hook, bind Git/REST calls to exactly the
returned repository and operation, and keep the token out of worker results,
logs, environments and agent context. Reuse the existing hardened Git transport
and PR APIs; do not add a generic token endpoint or an arbitrary shell callback.
The lease is an authorization boundary for trusted built-in operations, not an
arbitrary-agent shell sandbox.

`executeTeamGit` and `TeamGitMachineExecutor` in `backend/githubExecution.ts` define
the machine-side handoff: only clone/fetch/push, backend-authorized machine and
repository, no generic command or path supplied by another member. The routing
layer must resolve the Space's machine-local mapping, bind the execution request
to the authenticated worker/session and current requesting member, and carry
credentials through an authenticated, ephemeral private channel. Do not place
tokens in the existing durable worker request/result tables or event stream.
There is no credential-delivery protocol implemented by this slice. Reject
execution until that private channel exists; do not route through ambient native
Git. Reuse `GitHubGitTransport` with an operation-scoped token adapter, reject
account-token requests, assert exact repository on every repository-token request,
force explicit App transport, and retain its config/helper/remote hardening.
PR REST execution can remain backend-side using the same issuer callback, with
explicit repository and PR arguments checked by the built-in handler.

Stage 7/Changes must expose explicit personal/team selection, load grant metadata,
request authorization for each team operation and show denied/unavailable errors
without fallback. Repository provisioning must use the same authorization hook
for clone/fetch. Live granted/denied GitHub fixtures, remote execution and UI flows
remain unverified. Stage 8 acceptance remains open until those pieces are wired.

## Verification

Independent review fixed installation authority isolation and added cross-team denial
and secret-error regressions. Focused GitHub/settings suites: 14 tests, 63 assertions
passed. Existing native Git/PR suites: 97 tests, 361 assertions passed. Daemon and
protocol typechecks, scoped Biome and whitespace checks passed. No live fixture
was configured or used; full suite and desktop flow were not run.

Issuer mock integration checks cover JWT signatures, narrowed requests, wrong App,
repository ID/name mismatch, excess permissions, mid-issuance revocation, token
revocation failure and admin-only HTTP provisioning. No real GitHub operations.
API behavior was checked against [GitHub installation token documentation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
and [GitHub App REST endpoints](https://docs.github.com/en/rest/apps/apps).

Follow-up `eb1ebb8b`: independent review fixed expiry before callback. Final combined
issuer/authorization/settings run passed 26 tests and 216 assertions; daemon
typecheck, scoped Biome and whitespace checks passed. The typed machine hook has
no direct execution test because the private machine channel is not implemented.
Live GitHub behavior remains a Review gap, not completed acceptance.

## Built-in execution follow-up

`githubOperations.ts` supplies actual fixed clone/fetch/push execution through
`GitHubGitTransport`, with forced App mode and exact repository validation before
running any command. It accepts only a trusted machine-local mapping, never remote
paths or arbitrary Git arguments. Command output is discarded and failures are
sanitized. Backend PR execution uses the existing `GitHubApi` and fixed repository
endpoint with an explicit title/body/head/base; no provider or personal credential
is consulted.

The ephemeral channel uses the existing authenticated worker WebSocket, separate
from durable envelopes, receipts and outbox. Requests bind backend, machine, Space,
requesting actor, repository and one built-in operation. A socket replacement or
disconnect rejects pending requests without replay. The only operation response is
a fixed boolean acknowledgment; upstream tokens, command output and provider
responses never become user results. Timed-out writes have uncertain completion
and must not be automatically repeated.

Stage 5 commit `1699e93de` was inspected, not merged. Its worker store exposes
`folderLinks(backendId, spaceId)` and `projectOf(backendId, spaceId)`; the eventual
trusted resolver must select the exact local folder by the granted repository,
verify its real path and origin, and resolve push branch or clone destination
locally. It must not infer another member's personal identity. Until the mapping
resolver is supplied, worker Git execution fails closed. Changes still needs an
explicit team/personal selection and the operation invocation UI.
