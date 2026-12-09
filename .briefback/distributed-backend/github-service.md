# Team GitHub execution contract

CLO-648 remains in Review until live granted/denied GitHub and desktop acceptance.
No real GitHub account operations have been performed by this work.

## Configuration and grants

The backend owns installation/team bindings and Space/repository grants.
`github-installation-bind <installation-id> <team-id>` and
`github-installation-revoke <installation-id>` use the existing backend admin CLI.
The admin-only endpoint is `POST /v1/github/installations` with
`{installationId, teamId}`; null revokes. Team administrators replace repository
grants through `PUT /v1/spaces/:space/github`; GET returns only grant metadata.
An empty operation list revokes repository access. Revision checks invalidate
outstanding authorizations on replacement. Binding does not install an App on GitHub.

Configure `CLOWDY_BACKEND_GITHUB_APP_ID` and
`CLOWDY_BACKEND_GITHUB_PRIVATE_KEY` (private PEM file path) on the backend only.
The backend entry point loads the concrete issuer. It signs RS256 App JWTs,
checks installation/App identity, requests one repository ID and only the required
permissions, verifies returned repository name/ID and permissions, then verifies
repository identity through REST. It rechecks local bindings and expiry before
credential use and revokes the token afterward. Revocation failure is reported,
with upstream expiry as the remaining limit. No token is cached or returned by HTTP.

Permissions: Contents read for clone/fetch, Contents write for push, Pull requests
write for PR creation. No workflow or administration grants, personal credentials,
GitHub CLI fallback or branch-protection bypass.

## Execution

`POST /v1/spaces/:space/github/execute` takes explicit `identity: "team"`,
`repository`, `machineId`, `operation`, `chatId` and `folderId`. PR creation also
accepts `pullRequest: {title, body, head, base}`. It returns only `{ok:true}`.
Backend validates Space membership, private-chat access, exact chat machine/folder,
portable folder GitHub identity, machine grants and installation grant. Fetch,
push and PR require a ready chat. Validation repeats after asynchronous issuance.
The internal 60-second authorization is consumed once; errors never trigger replay.

Git credentials travel on a separate in-memory exchange over the existing
authenticated worker WebSocket. They never enter durable envelopes, receipts,
outbox, transcripts, results or logs. Each request binds backend, machine, Space,
actor, chat, folder, repository and operation. Responses contain only ID and fixed
status. Socket replacement/disconnect rejects pending requests and aborts worker
operations; timeout has uncertain completion and must not automatically retry writes.

The production worker resolver uses Stage 5 `chatLink`, `projectOf` and
`folderLinks`, checks the local chat/project/folder, and resolves the actual pinned
worktree through `resolvePlace`. Push branch comes from local HEAD. Clone uses the
existing managed `WorkspaceProvisioner` with its locks, markers and cleanup, with
an injected scoped clone operation. No caller-supplied path or arbitrary Git argv
is accepted. `runTeamGit` uses the existing `GitHubGitTransport` with forced App mode,
exact origin validation and a required scoped credential callback before process
execution; raw process output is discarded. PR runs backend-side through existing
`GitHubApi` using only the exact repository token and explicit PR fields.

## Remaining acceptance and lifecycle boundary

Changes must expose explicit personal/team selection and invoke this endpoint.
Personal native Git/gh remains separate and selectable; this service never borrows
a prior member's personal credential. Arbitrary agent shell isolation is outside
this built-in operation boundary.

Initial provisioning now requires `gitIdentities` on
`POST /v1/spaces/:space/chats`: an exact map from every Git folder ID to
`"team"` or `"personal"`. Plain mapped folders need no identity. Missing, unknown
or partial choices are rejected before any provisioning. Personal is permitted
only when the authenticated actor owns the selected machine. Team choices require
clone grants for every selected repository; all policies are validated before
cloning the first repository. The backend performs scoped ephemeral clone first,
then queues credential-free `chat.create`. Failed or unavailable team access
never falls back to native credentials. The worker repeats the owner/policy checks,
requires preprovisioned team folder mappings, and refuses native clone for team
folders even if a mapping disappears before provisioning.

Changes/create-chat UI contract: load portable Space folders and grant metadata,
collect a choice for each Git folder, disable personal on a colleague's machine,
and send the exact `gitIdentities` map together with commandId, machineId, folderId
and workspace. The HTTP request remains pending during initial team clone; show
frontend-to-backend loading and surface denied/unavailable errors. Retry with the
same commandId and unchanged choices; changing choices requires a fresh commandId.
No credential or installation token is supplied by the UI. Existing prepared-chat
Changes operations continue to use the explicit `/github/execute` contract above.

Team `workspace.mode: "worktree"` now uses the same selector and initial creation
endpoint. The selected team folder requires both clone and fetch grants before
any provisioning begins. After team clones, the backend sends an internal
`initial: true` fetch to the authenticated worker, scoped to the exact portable
folder/repository. Public Changes requests cannot set this internal field.
The worker fetches through the existing hardened transport, then resolves the
requested local/remote base to a full immutable commit hash. Durable chat creation
contains policy and base choice, never credentials. The machine's workspace row
pins the verified hash; first-turn worktree creation resolves that commit locally
and performs no native network fetch. Missing base or denied/unavailable fetch
fails rather than using an old ref or personal credentials.

Selector API: send `workspace: {mode: "worktree", base: "origin/main"}` together
with the exact `gitIdentities` map. Omitting base selects the mapped checkout's
HEAD commit after scoped fetch. Local branch and full commit bases are resolved
locally; remote bases must use origin tracking refs. The owning user can instead
choose explicit personal identity, retaining existing native worktree behavior.

Live GitHub granted/denied, remote TLS deployment, Windows physical execution,
desktop selection remain Review gaps. Tests use mocked
GitHub HTTP, local Git fixtures and real local backend/worker WebSockets only.
The full suite has not been run.

GitHub references: [installation token scope](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app),
[App REST endpoints](https://docs.github.com/en/rest/apps/apps).

Verified implementation: `75bf7a1d`, integration `9be21272`, pinned production wiring
`4948fbe9`. Integrated eight-suite command: GitHub channel/operations/issuer/grants,
worker mapping, backend chats/machines, workspace provisioning — 57 pass, 441
assertions, exit 0. Daemon typecheck, scoped Biome and whitespace checks passed.
Independent review confirmed the security boundary; its separate provisioner run
had one test-commit signing-agent failure, while the integrated run passed.

Initial onboarding `42448c70` supersedes the earlier native-before-team risk.
Final focused nine-suite run passed 52 tests/377 assertions, exit 0, including
real first-clone/provisioner/WorkerChats fixture with local Git and no GitHub
configuration. Daemon/protocol typechecks, scoped Biome and whitespace checks
passed. Independent review confirmed root first-clone ordering, no-selection and
denial gates, idempotent retry and owner-only personal mode.

Team-worktree implementation `2e46fe3e`, based on authorized integration
`32f17c06` of `clowdy/dev` `e5f65c859`, supersedes prior unsupported-worktree notes.
Real onboarding fixture creates an actual ready worktree whose HEAD equals the
remote commit added after clone and fetched through scoped authorization. Tests
also cover denied fetch before clone, unavailable/unauthenticated remote bases,
deleted remote refs and a branch colliding with a full commit hash.

Independent integrated rerun: 12 backend/task/chat/GitHub/provisioning/worktree
suites, 112 tests/793 assertions passed, exit 0. Daemon/protocol typechecks, scoped
Biome and whitespace checks passed. One earlier combined prune fixture failed
without an established cause; isolated and combined rerun passed, with safe local
Git diagnostics added for recurrence. No full workspace suite or live GitHub run.
