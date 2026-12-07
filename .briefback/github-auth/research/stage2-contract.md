# Stage 2 daemon contract for the desktop (Stage 3)

What the daemon offers after Stage 2. The types are in `packages/protocol/src/github.ts` and `git.ts`; the routes are in `api.ts`. All changes are additive: the old `gh` setup routes and `no_gh` values still exist so the desktop compiles, and Stage 3 removes them.

## Connection

| Route | Answer |
| --- | --- |
| `GET /v1/github/app` | `GitHubAppStatus { connected, authorization?, failure?, installUrl }` |
| `POST /v1/github/app/authorize` | `{ ok: true }`. Starts the device flow; the code appears in `authorization`, and a running flow is replaced |
| `POST /v1/github/app/authorize/cancel` | `{ ok: true }` |
| `POST /v1/github/app/disconnect` | `GitHubAppDisconnectResult { revokeUrl }`. Local credentials are removed at once; the user revokes on GitHub at `revokeUrl` |
| `GET /v1/projects/:id/git/github-access?folderId=&workspaceId=` | `GitHubRepositoryAccess`: `not_github`, `invalid_remote { detail }`, or `granted`, `login_required`, `grant_required` or `unavailable` with `{ owner, name, installUrl }` |

Every change of the connection is announced with `github.changed`. No token appears in any answer.

## Errors of built-in GitHub operations

Fetch, pull, update, push, sync, clone, the merged-branch push, branch deletion on origin and PR reads/creation fail for lack of access with `details: GitHubAccessDetails { github: 'login_required' | 'grant_required' | 'unavailable', owner?, name?, installUrl }`. Login and grant problems are `conflict` (409); `unavailable` is 503. A remote that mixes GitHub with other addresses, or whose `insteadOf` wins over Clowdy's, is `conflict` without these details. The base fetch of a new chat worktree logs the problem and uses the last fetched base.

## Pull requests (`GitHubAccess`)

- `grant_required` is new: the repository is not granted to the app.
- `not_signed_in` now means no GitHub account is connected to the app.
- Hosts other than github.com and gitlab.com, GitHub Enterprise included, are `unsupported`.
- `no_gh` is never produced.

## Publish

`GitPublishRequest` keeps its shape, but the daemon no longer creates repositories, because it does not request Administration permission.

1. The UI calls publish. Without a repository it gets 409 with `GitPublishDetails { reason: 'create_required', owner, name, createUrl, installUrl }`. A private repository that exists but isn't granted looks the same to GitHub, so the message offers both creating it and granting access.
2. A public repository that exists but isn't granted gets 409 with `GitHubAccessDetails { github: 'grant_required' }`.
3. The UI opens `createUrl` and then `installUrl`, and calls publish again.
4. The daemon refuses a repository that already has branches, then sets `origin` to `https://github.com/<owner>/<name>.git` and pushes through the scoped transport.

`GitHubAccountResult` comes from the app connection: the account login and its organizations.

## Not verified

These have not been tried against live GitHub: device flow and refresh, whether `/user/orgs` works with an App user token, and whether `github.com/new` honours its prefill parameters. Windows has not been run.
