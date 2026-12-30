# Deliver work from a shared device

**Goal:** a member of an Organization working on a device shared with them pushes, syncs and opens pull requests from the app and through the agent without the device's owner, also when the device has only the Clowdy GitHub App connected.
**Task:** CLO-1149. **Branch:** `kachurun/shared-device-git`, from `kachurun/mobile-web-shell`.
**Earlier decisions:** `.briefback/github-auth/plan.md`, [Device transport map](../docs/map/device-transport.md#boundaries).

## Decisions of the user

1. The buttons are open to a member whenever the device can do it. A sign-in on the device (gh, glab, SSH) works first and as before. A repository in App mode does every one of these through the App. GitLab and other hosts stay native.
2. The daemon carries the agent's push. The agent types plain `git push`, `git pull` and `git fetch` and never sees the token. A pull request has a command of its own under `clowdy git`.
3. Commits of a member carry the name and email of their Clowdy account: the Commit button, the agent and the terminal.

## Decisions of the coordinating chat

- Open to members: `git-remote`, `git-sync`, `git-pull-request-create`, `git-pull-request-ci-rerun`, `chat-ci-rerun`, `git-message`. With the owner: GitHub access, the GitHub and GitLab accounts, publishing a repository, clone, device settings, deleting remote branches.
- A member acts only in the projects and places they can use. The destination of Sync or a merge is judged like the place itself. Revoked access stops the next request.
- An older device says that it needs an update.
- The wrapper hands over only for a repository in App mode, only `origin`: a push of the current branch to its own name, pull and fetch. Everything else there is refused with one line. A native repository runs the real git as before.
- The daemon builds the git arguments. Nothing of the caller's arguments, configuration, hooks or environment reaches the git that holds the credential beyond what the transport checks.
- The owner's agent has the same wrapper. No special path for members.
- The member's profile comes from the backend. Author and committer variables carry it. The owner's signing key does not sign a member's commit. Without a profile the device's own identity is used.
- Out of scope: isolation between people on one device, per-member GitHub accounts, the hosted App issuer, `gh` in App mode, the wrapper in terminals.

## Decisions made while building

- The owner-only rule has a third place besides the two tunnel ends: `OWNER_ONLY_ROUTES` in `http/routes.ts`. The project of every `/v1/projects/:id/...` route is judged there too.
- `git-auto-sync-get` and `pull-request-attribution-get` are readable by a member. Without them creating a pull request fails before it is sent and a commit does not sync as the device is set to. Changing them stays with the owner.
- A checkout that is no folder of the project and no worktree of the caller's is refused as a destination. For the owner only another person's worktree is.
- The transport refuses a certificate authority set in the repository's own configuration, and runs no program the repository configures while the credential exists.
- The profile is kept in `member_profiles` (migration 84), so a turn that runs while the member is away has it.
- `GIT_CONFIG_PARAMETERS` turns signing off, not `GIT_CONFIG_COUNT`: Codex keeps variables named `KEY` from a shell command, and git then fails on every call.
- A member's commits are unsigned also when the backend sent no profile.

- The wrapper reads a list of the App's repositories beside it (`github-app-repositories`), so a native repository costs no call to the daemon. The daemon judges again.
- No program of the repository or the person runs while the credential exists, whether git asked for it or not. Git signs in from `~/.netrc` without asking and reads a public repository without a sign-in, and then the file stayed there for a hook. A push gets a hooks folder of the daemon, whose `pre-push` and `reference-transaction` remove the credential and then become the real hook. Fetches run no hooks. A clone gets its files after the credential is gone, because a filter may run for them. File monitor, lister of alternates, maintenance, signed pushes and submodule pushes are off for the run.
- `http.proactiveAuth` (git 2.46 and later) makes the App's sign-in win over `~/.netrc`. An older git may still use the account of `~/.netrc`; the credential is not exposed there either.
- A hook written in the configuration (`hook.<name>.command`, newer gits) is off in a fetch, and a push with one for `pre-push` is refused, not skipped in silence.
- The wrapper asks git for the address of `origin` with the same options as the command and hands over only a repository in the list, on Windows too. For any other nothing of Clowdy's is started. A listed one with no daemon fails on one line.
- The agent's `git pull` is refused where `pull.rebase`, `branch.<name>.rebase` or `pull.ff` ask for something else than the daemon's merge. The Pull button merges as before.
- `clowdy git pr-create` without `--base` takes the base of the chat's worktree, else the default branch.
- A member starts CI again only for a repository of the Space's folders, also when the chat follows another.
- `clowdy git pr-create` and `clowdy git carry` are not approved by themselves in a chat that asks, as `git push` is not.

## Known limits

- Git LFS in App mode: its files go from the `pre-push` hook, which has no credential of the App. It works where the device signs in to LFS itself, and otherwise the push stops with one line that says so.
- Hooks of a carried command run in the daemon's environment. They do not see variables the agent set in its shell (`SKIP=...`, `HUSKY=0`), nor its `PATH`.
- `git.cmd` was not run on Windows. Its test reads the script.
- The credential is a file of the device's user for the length of one operation. A program of the same user that watches the folder of the daemon can read it, as it can read the owner's other keys. Isolation is out of scope.
- The machine's own Git configuration (`~/.gitconfig`) is trusted, and an agent of the same user can change it.
- `git ls-remote`, `git remote update` and `git clone` of an App repository stay with the real git.
- An agent of a member that is running when their access is revoked goes on until its turn ends, as before. Unlinking the Space stops its push.

## Stage 1 – Buttons on a shared device (CLO-1150)

- [x] Complete
  - [x] Operations open to members with the contract revision that brought them, both tunnel ends
  - [x] Destination guard for Sync and merge
  - [x] App: update message, no owner-only reads shown as errors
  - [x] Tests as a member and the owner, native and App mode

**Commit:** `e7726818f`.

## Stage 2 – A member's name in commits (CLO-1151)

Depends on stage 1 (the contract revision).

- [x] Complete
  - [x] Profile from the backend with the request, kept on the device
  - [x] Commit button, agent and terminal
  - [x] Tests of the three ways

**Commit:** `d1d8f604e`.

## Stage 3 – The agent's push, pull and fetch through the App (CLO-1152)

- [x] Complete
  - [x] Transport hardening
  - [x] `git carry` for the wrapper, sh and Windows
  - [x] `clowdy git pr-create`
  - [x] System skills, tool lists, CHANGELOG, README
  - [x] Hostile test for the token

**Commits:** `671b64113`, then the fixes of the independent review.

## Checks

New: `apps/daemon/test/{shared-device-git,member-commits,agent-git,git-carry}.test.ts`. Focused daemon, protocol and app tests, typecheck and lint of touched packages. The coordinating chat owns the full gate and the review.
