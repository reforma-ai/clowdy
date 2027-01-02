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

## Whose access is used

The connection of the Organization, when all of this holds: the chat belongs to the Automations account, `origin` is a repository on GitHub.com that is a folder of the Space, and the grant of that repository in the Space names the operation. Otherwise the Git of the device, and the agent is told so. Once an operation is granted and refused, nothing else is tried in its place. In a Personal organization automations use the Git of the person's device.

A repository that has any grant is merged with the connection or not at all.

The readiness of a device, the page of a run (`git` in `AutomationRunDetail`) and the instructions of the agent say which access is used. Saving an automation answers with a warning at `work.result` when the result is not possible by the grants and by what the device said last. It stops no save.

## Refusals

The reasons and their words are in `backend/githubRefusal.ts`: the App is not set up on the server, the repository has no grant in the Space, the operation is not allowed, the installation is gone or suspended, it does not cover the repository, it lacks a permission, the device lost its access, the chat is unknown or belongs to a person, the repository is not that of the folder, GitHub stopped taking the token during the operation, GitHub or the device did not answer.

## What an agent could still reach

The token is never in arguments, environments, remotes, files of the repository, logs, errors or transcripts. Two things stay, since an agent with full permissions runs as the same user as the daemon:

- While a clone, fetch or push runs, the token is in a file of the daemon that only this user can read (`<data>/organization-git` or `<data>/team-github-credentials`) and in the memory of `git`. An agent that looks for it at that moment can read it. It is good for that one repository with read or write access to its contents, until Cloud revokes it when the operation ends, at most about 130 seconds later. If the revocation fails, GitHub ends the token an hour after it was made.
- The credential the device is enrolled with lies in the daemon's data. Whoever reads it can ask Cloud for the same operations in every repository that is granted to the Spaces this device serves, in the name of a chat of automations there, until the device is removed from the Organization or revoked.

So a grant trusts the device with the repository for as long as the device is shared. Grant a repository only in Spaces whose devices may have it, and keep the default branch protected. Running agents as a user of their own would close both.

## The App

Permissions of the repository: **Contents** read and write, **Pull requests** read and write, **Checks** read, **Actions** read. Metadata read comes with them. A push that changes `.github/workflows` also needs **Workflows** write, which no token asks for today, so GitHub refuses it.

An administrator binds the installation (`POST /v1/github/installations`) and sets what is allowed for a repository in a Space (`PUT /v1/spaces/:space/github`). There is no page for it yet.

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
