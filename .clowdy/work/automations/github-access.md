# GitHub access of the Organization

How the chats of the Automations account reach GitHub with nobody signed in on the device (`CLO-1350`).

## Who does what

| Work | How |
| --- | --- |
| First clone, and the newest state before a run | Cloud starts it on the device over the worker's channel before there is a chat (`automationDevices/organizationGit.ts`) |
| `git push`, `git pull`, `git fetch` in the agent's shell | The wrapper of `git` hands them to the daemon, which asks Cloud for the access at that moment (`POST /v1/spaces/:space/github/git`) |
| `clowdy git pr-create`, `pr-list`, `pr-comment` | Cloud asks GitHub itself (`POST /v1/spaces/:space/github/pull-requests`). No token reaches the device |
| `clowdy git pr-merge` | The Team merge that was there before (`POST /v1/spaces/:space/github/merge`) |
| Commits | `Automations <noreply@clowdy.app>` as author and committer |
| Script steps | The Git of the device, as before |

There is one way to hand out tokens: a grant (`github_grants`), a lease for one operation, and `GitHubInstallationIssuer.withToken`, which makes a token for one repository with what that operation needs and revokes it after. The device gets it only over the authenticated channel of its worker, and only for an operation that waits for it under a one-time ID.

An operation is done only for a chat of a run that this device works for in this Space, whose automation was not removed (`automations/chatRun.ts`). A chat is the run's when the device reported it with the run, and it stays so after the run ended, since people may go on in it. A chat that was just opened is not reported yet, so while the run goes on the device may name the run itself. A thread is known by the nearest chat above it that has a step of the run, so one that is opened after the end works too. A chat of a run that Cloud no longer keeps gets nothing.

## Whose access is used

The connection of the Organization, when all of this holds: the chat belongs to the Automations account, `origin` is a repository on GitHub.com that is a folder of the Space, and the grant of that repository in the Space names the operation. Otherwise the Git of the device, and the agent is told so. Once an operation is granted and refused, nothing else is tried in its place.

When Cloud does not say what is granted (429, 5xx, a timeout, no network), the daemon goes by what it heard last. After a restart it has heard nothing, and then the operation fails only when the run was told to use the connection (`git: 'organization'`) or is not known. A run with the Git of the device, or in a folder without a repository, goes on with the device's.

The connection is used only from the chat's own checkout or a folder of its Space. In a chat of automations, a fetch, pull or push that the grant names is refused anywhere else: in another clone, in a repository named by `--git-dir` or `GIT_DIR`, with an `origin` of several addresses, or with the address typed in the command. What the grant does not name goes the way of the device there too. The wrapper of `git` on the agent's `PATH` hands every one of these commands to the daemon, which reads the remotes of the checkout and the words of the command. This keeps an agent from taking the wrong account by mistake. An agent that runs another `git` by its path goes around it, and then has only what the device's own sign-in allows. In a Personal organization automations use the Git of the person's device.

A repository that has any grant is merged with the connection or not at all. `pr-merge` there needs `--sha`, the commit that was checked.

The default branch is changed only where `merge_pull_request` is granted. The device names the branch of each push, Cloud compares it with the default branch GitHub has at that moment, and refuses before the token leaves. That holds for Sync, for the push after a local merge and for deleting a branch. The agent is told to push a branch of its own.

When `pr-create` finds a pull request that is open for the branch already, it says so and links it to the chat, so one whose answer got lost is not missed.

The readiness of a device, the page of a run (`git` in `AutomationRunDetail`) and the instructions of the agent say which access is used. Saving an automation answers with a warning at `work.result` when the result is not possible by the grants and by what the device said last. It stops no save. A grant that was taken back shows there at once.

The readiness asks GitHub for the installation of the repository, and makes a token for the granted repository ID with Metadata read alone to learn the name behind the ID. That token stays in Cloud and is revoked at once. A repository that was renamed, moved or made again under its name has to be granted again. A missing permission counts only for what needs it: Contents read for a clone that is not there yet, Contents write for a push or a merge, Pull requests write for a pull request (`connection_no_pull_requests`).

## Refusals

The reasons and their words are in `backend/githubRefusal.ts`: the App is not set up on the server, the repository has no grant in the Space, the operation is not allowed, the installation is gone or suspended, it does not cover the repository, it lacks a permission, the device lost its access, the chat is unknown, belongs to a person or to no run, the default branch may not be changed, the repository is not that of the folder, GitHub stopped taking the token during the operation, GitHub or the device did not answer.

## What an agent could still reach

The token is never in arguments, environments, remotes, files of the repository, logs, errors or transcripts. Two things stay, since an agent with full permissions runs as the same user as the daemon:

- While a clone, fetch or push runs, the token is in a file of the daemon that only this user can read (`<data>/organization-git` or `<data>/team-github-credentials`) and in the memory of `git`. An agent that looks for it at that moment can read it. It is good for that one repository with read or write access to its contents, until Cloud revokes it when the operation ends, at most about 130 seconds later. If the revocation fails, GitHub ends the token an hour after it was made.
- The credential the device is enrolled with lies in the daemon's data. Whoever reads it can ask Cloud for the same operations in every repository that is granted to the Spaces this device serves, in the name of a chat of a run there, until the device is removed from the Organization or revoked. A chat it invents gets nothing by itself. Whoever reads the credential can read the IDs of the runs and their chats as well, so this narrows what is possible and is no wall. With a push token in hand nothing but GitHub's own rules keeps the default branch.
- With the same credential `POST /v1/worker/github/delete-origin` gives a token that can write the contents of a repository granted with `push`, and it asks for no chat. It is there to delete the branch of a removed worktree: Cloud ties the token to the removal the device names, and it is the device's own code that deletes only that branch and refuses the default one. Whoever holds the credential can make up a removal, so the limits of a chat do not hold on this way.

So a grant trusts the device with the repository for as long as the device is shared. Grant a repository only in Spaces whose devices may have it, and keep the default branch protected. Running agents as a user of their own would close both.

## The App

Permissions of the repository: **Contents** read and write, **Pull requests** read and write, **Checks** read, **Actions** read. Metadata read comes with them. A push that changes `.github/workflows` also needs **Workflows** write, which no token asks for today, so GitHub refuses it.

Two people set it up, in this order:

1. The operator of the Clowdy server, and not an administrator of the Organization, binds the installation to the Organization with `github-installation-bind <installation> <team>` (`apps/daemon/src/backend/admin.ts`, `POST /v1/github/installations` with the credential of the server's administrator). Before that the operator makes sure that the installation is the Organization's own. Binding it again, or taking it away with `github-installation-revoke <installation>`, removes the grants made with it.
2. An administrator of the Organization allows each repository in the folder of a Space: Settings > Spaces > the Space > the folder > Edit, **GitHub access for automations**. It is shown only to an administrator of a team Organization and for a folder whose address is on GitHub.com. An older Cloud shows no choice.

| Choice | Operations of the grant |
| --- | --- |
| Off | none, and the device uses its own Git as if there were no grant |
| Read | `clone`, `fetch` |
| Push and pull requests | those and `push`, `create_pull_request` |
| Push, pull requests and merging | those and `merge_pull_request`, which opens the default branch |
| Custom | any other set, made through the API. It stays until another choice is saved |

The devices shared with the Space get that access. The choice saves with `PUT /v1/spaces/:space/github`, which needs `repository`, `installationId`, `repositoryId`, `operations` and `revision` (0 for a new grant, else the one it has now). `GET /v1/spaces/:space/folders/:folder/github` gives an administrator the two IDs and what the App may do there, or the reason why there is no access: `not_configured` (no App on the server), `not_bound` (no installation of this Organization), `not_installed` (suspended), `not_covered` or `unavailable`. It answers only for folders of the Space, and an installation of another Organization reads as `not_covered`. Choices for which the App lacks a permission are disabled.

A grant belongs to a repository and not to a folder, so it stays when the folder gets another address or is removed. No operation uses it then.

## To try with a real repository

Everything above is checked against a fake of GitHub's API and a local Git server over HTTPS. With access to a test repository:

1. Bind the installation, grant a private repository in a Space with all five operations, and look at the readiness of a device that is not signed in.
2. Run an automation with the result Pull request on a device without the clone: the clone, the push, the pull request, the name of its author (`<app>[bot]`) and the avatar of the commits.
3. Create a pull request in a private repository with Contents read and Pull requests write alone.
4. Comment on a pull request with Pull requests write alone, which GitHub documents for the issue comments of a pull request.
5. Merge with Merge when ready on: Clowdy has to see the checks with Checks and Actions read.
6. Merge against a branch rule that asks for a review: GitHub has to refuse, and the agent has to report it.
7. Push a change of a workflow file: the refusal has to be readable.
8. Take the repository out of the installation, suspend the installation, uninstall it, and remove a permission: each has to give its own reason, within 5 minutes in the readiness and at once in an operation.
9. Push something big on a slow line: the operation has 120 seconds.

## Not covered

- Following CI, and reading reviews on a device where nobody is signed in, beyond what Merge when ready reads
- Editing or closing a pull request, and `clowdy git workflow-run`
- Force pushes, tags and other branches than the current one, as for every repository that goes through the daemon
- Repositories outside GitHub.com
