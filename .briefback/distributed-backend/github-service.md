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

No production installation issuer is configured in this slice. The current
personal user-token App adapter cannot mint installation tokens and must not be
reused as a team credential. Deployment needs an explicitly configured backend
App signer/issuer, administrative CLI or HTTP provisioning for the existing
`bindInstallation(admin, installationId, teamId | null)` service method, and real granted/denied
repository validation. No real account operations were attempted.

Worker routing must carry the requesting member and operation authorization to a
trusted executor, redeem through this hook, bind Git/REST calls to exactly the
returned repository and operation, and keep the token out of worker results,
logs, environments and agent context. Reuse the existing hardened Git transport
and PR APIs; do not add a generic token endpoint or an arbitrary shell callback.
The lease is an authorization boundary for trusted built-in operations, not an
arbitrary-agent shell sandbox.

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
