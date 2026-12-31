# GitHub App support for Merge when ready

Feature task `CLO-1290`. The coordinating chat works in `kachurun/macos-folder-permissions`.

## Behavior

- Use the existing Merge when ready setting and the ready notification for a linked pull request. The current Autopilot policy controls whether a chat can merge when ready. Scheduled automation belongs to `CLO-282`.
- Retain native GitHub and GitLab access. When the repository uses a connected GitHub account, use the account's GitHub App credential. A Team installation can merge as the App only with a separate repository grant in its Space.
- Use the exact reviewed head SHA. GitHub enforces reviews and branch protections. Agents receive neither installation nor user credentials.

## Stages

- [x] `CLO-1292` Add the worker operation for a Team installation, an explicit repository grant and tests for the lease, target binding and GitHub response.
- [x] `CLO-1291` Connect the existing ready notification and CLI to the configured identity. Test the policy, target and pinned commit, review the combined change and run focused checks.
- [x] `CLO-1293` Read readiness through a Team installation for opted-in repositories so a missing personal GitHub sign-in cannot prevent the wake. Use a read-only token and fail closed on unreadable checks.

The worker calls `POST /v1/spaces/:space/github/merge` with `{ chatId, folderId, repository, number, sha, method, grant }` and receives `{ sha }`. `sha` in the request is the reviewed head and in the response is the merge commit. The route binds the worker and registered chat to a current Team grant containing `merge_pull_request` and matches the installation, repository and revision of the grant from the ready notice. A repository with a Team grant stays on that route if consent is missing or the request fails. Repositories without a Team grant use their own GitHub connection.

## Verification

- 231 focused Bun tests pass. They cover Autopilot, tool and skill contracts, GitHub requests and leases, head and grant changes, and a Team-only wake through an actual local collaboration backend with stubbed GitHub responses.
- Daemon and protocol typechecks, Biome on changed sources, and the Git whitespace check pass.
- Independent review covered credential isolation, grant revocation and replacement, destination and head changes, unresolved reviews, and incomplete checks. No live PR was used as a test.
