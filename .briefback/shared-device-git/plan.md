# Deliver work from a shared device

**Goal:** a member of an Organization working on a device shared with them pushes, syncs and opens pull requests from the app and through the agent without the device's owner, also when the device has only the Clowdy GitHub App connected.
**Task:** CLO-1149. **Branch:** `kachurun/shared-device-git`, from `kachurun/mobile-web-shell`.
**Earlier decisions:** `.briefback/github-auth/plan.md`, `.briefback/org-shared-resources/plan.md`.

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

## Stage 1 – Buttons on a shared device (CLO-1150)

- [ ] Complete
  - [x] Operations open to members with the contract revision that brought them, both tunnel ends
  - [x] Destination guard for Sync and merge
  - [x] App: update message, no owner-only reads shown as errors
  - [x] Tests as a member and the owner, native and App mode

**Commit:** `e7726818f`.

## Stage 2 – A member's name in commits (CLO-1151)

Depends on stage 1 (the contract revision).

- [ ] Complete
  - [x] Profile from the backend with the request, kept on the device
  - [x] Commit button, agent and terminal
  - [x] Tests of the three ways

## Stage 3 – The agent's push, pull and fetch through the App (CLO-1152)

- [ ] Complete
  - [ ] Transport hardening
  - [ ] `git carry` for the wrapper, sh and Windows
  - [ ] `clowdy git pr-create`
  - [ ] System skills, tool lists, CHANGELOG, README
  - [ ] Hostile test for the token

## Checks

Focused daemon, protocol and app tests, typecheck and lint of touched packages. The coordinating chat owns the full gate and the review.
