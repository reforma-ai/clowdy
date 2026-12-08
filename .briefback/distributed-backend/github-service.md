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

Initial team onboarding is still incomplete: Stage 5 `chat.create` starts ordinary
native provisioning before a later team clone request on a pending chat. The team
clone operation itself is scoped, but that earlier native provisioning is not
controlled by this endpoint. Add explicit team identity to initial provisioning,
or provision through the team operation before creating the chat, before claiming
that initial team clone never consults native credentials. Existing prepared-chat
team fetch/push and backend PR use the actual scoped execution path.

Live GitHub granted/denied, remote TLS deployment, Windows physical execution,
desktop selection and first team onboarding remain Review gaps. Tests use mocked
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
