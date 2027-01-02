# Git Flow & Commit Convention

How we work with Git: branches, commits, packages.

**Goals:** clean history, predictable releases, automation-friendly.

## Tools

Use Git CLI for branches, commits, and pushes, and GitHub CLI (`gh`) for pull
requests and CI checks. GitHub Desktop is optional.

## Where work happens

There are two places to work, and the folder you are in decides the rules. Check it before the first commit: in a worktree `git rev-parse --git-dir` ends in `.git/worktrees/<name>`, in the main checkout it is `.git`.

- **A worktree** is the own folder and branch of a chat. The app makes one when the user picks **New worktree** for a chat, and an agent may open one with `./clowdy worktree add` (Worktrees). Work there follows In a worktree, and none of it touches `next`.
- **The main checkout**, on the branch `next`, is where the user's app runs and where the chats started without a worktree work together, at the same time. What changes in the tree shows in the running app at once. Work there follows Sharing the tree.

`next` starts from `main` and lands back on it through a pull request (Pull Requests).

## In a worktree

The worktree and its branch are yours alone. `next` and the main checkout are not.

- Commit in the worktree, on its branch, as When to commit says.
- Push your own branch once a slice is verified and committed: `git push -u origin <branch>`, where `<branch>` is `git branch --show-current`. A commit that sits only on this machine does not exist for anyone else. Never push `next`.
- Never commit on `next`, never `cd` into the main checkout to commit or to change a file there, and never put the worktree on `next` (it is checked out in the main checkout). Read the main checkout only to see what the worktree lacks.
- Do not merge your branch into `next`, even when the work is finished, verified and reviewed. The user does that, with the app's merge action or by telling you in the chat to merge (Worktrees says how). Finished work waits on its branch until then.
- A worktree the app made belongs to the chat and to the user: do not remove it, do not delete its branch, and rename the branch only with `clowdy worktree name`.

## When to commit

Commit a slice as soon as it can stand on its own: one feature, one fix, one refactor, one docs change. Do not leave finished work from several features sitting uncommitted. A working tree full of files from different slices is a missed commit, not a draft.

- Finished a slice — commit it. The branch does not have to be ready for a PR.
- Several slices in the tree — split them. Stage only the files that belong to the commit you are making.
- Leave uncommitted only work that is still in progress.

## Sharing the tree

This section is for the main checkout, on `next`. In a worktree none of it applies: the tree is yours (In a worktree).

Several agents edit the same tree at once, so each one keeps it clean for the others: small commits, made right away, of its own files only.

- Commit a slice the moment it stands on its own, before the next one starts. A file that stays dirty for an hour is the one two agents end up editing.
- Stage and commit by path, never the whole tree: `git add <paths> && git commit -m "<message>" -- <paths>`. The paths after `--` keep the commit to those files even when another agent has staged something else. Never `git add -A`, `git add .`, or `git commit -a`.
- Before you commit, look at `git status` and the diff of your paths. Changes you did not make are another agent's work in progress: leave them alone. Do not reset, restore, checkout, stash, clean, or reformat them, and do not run `lint:fix` or a formatter over files you did not touch.
- A file that holds your edits and another agent's, which you cannot tell apart: commit it whole and name both changes in the message body. A whole file in one commit is better than a file nobody dares to commit.
- Do not switch branches, rebase, `reset --hard`, or rewrite commits in the shared tree: each of those changes the files under every other agent.
- `.git/index.lock` means another agent is committing. Wait a few seconds and run the command again. Delete the lock only when no git process is running.
- Push after every commit: `git push origin next`. A commit that sits only on this machine does not exist for the user's other checkouts, for a pull request, or for the next agent that clones. When the push is rejected because `origin/next` moved, run `git fetch origin && git merge origin/next` and push again; never force-push and never rebase. When it fails for another reason (the SSH key needs the user's approval, for one), leave the commits in place, say so once in the report, and do not work around it.

## Commit messages

All commits follow Conventional Commits:

```
<type>(<scope>): <short description>
```

### Types

- `feat` – new functionality
- `fix` – bug fix
- `chore` – maintenance (no product impact)
- `refactor` – code changes without behavior change
- `docs` – documentation
- `test` – tests
- `ci` – CI/CD config
- `perf` – performance
- `revert` – revert a previous commit

### Scope

Required when change affects specific package:

```
feat(editor): add drag selection
fix(api): handle empty token
```

If unclear or repo-wide, skip it:

```
chore: update dependencies
```

### Rules

- Present tense, no period, short and specific
- Type is required, lowercase only
- Subject minimum 4 characters
- Body lines max 250 characters
- No PascalCase or UPPER-CASE in subject

  Examples:

- ❌ `fixed stuff` (no type)
- ❌ `fix: bug` (subject too short)
- ❌ `fix: Fixed Bug` (PascalCase)
- ✅ `fix(auth): prevent token double refresh`
- ✅ `fix: Prevent auth token double refresh`

## Branches

### Main branches

- **`main`** – protected integration branch, source for Canary and approved Stable releases
- **`next`** – the working branch of the main checkout: the commits of chats that work there land here, and so do branches of worktrees once the user merges them. It reaches `main` through a pull request

### Feature/Fix branches

Only for a worktree (Worktrees) or when the user asks for a separate pull request. Day-to-day work in the main checkout is committed on `next`.

```
<nickname>/<short-description>
<nickname>/feat/<short-description>
<nickname>/fix/<short-description>
```

Examples: `max/feat/auth-token-refresh`, `max/fix`, `max/chore/update-dependencies`

## Worktrees

A worktree is for work that cannot share the tree. The app makes one for a chat when the user asks for it. An agent working in the main checkout decides to open one itself, without asking the user, when:

- the user asked for a separate branch or an isolated checkout;
- the task is big (several stages, a broad refactor) and would leave the shared tree broken for long;
- the agent has to run code that must not touch the user's running app or the other agents' files: a throwaway daemon with its own data folder, a migration try-out, a risky dependency change, an experiment that may be thrown away.

A small edit, a fix, or one more change on the day's work stays in the shared tree.

```
./clowdy worktree add <slug> [--from <ref>]
./clowdy worktree remove <slug>
```

`<slug>` is kebab-case. `add` creates a sibling directory `../clowdy-<slug>` on a new branch `<nickname>/<slug>`, then runs `bun install --frozen-lockfile` there. The branch starts from `origin/main`, fetched first, so it is clean and carries only what is released. `--from <ref>` starts it from another ref: `--from next` when the task builds on commits of `next` that are not on `main` yet. When the fetch fails (the SSH key needs the user's approval, for one), the branch starts from the last fetched `origin/main` and the command says so. `<nickname>` is `git config user.name`, lowercased, with spaces turned into hyphens.

Finished work stays on its branch, pushed, until the user asks for it to come back to `next`, with the app's merge action or in the chat. That holds for a worktree the agent opened as well: it pushes the branch and does not merge it. Work waiting in a worktree is the normal state, not a failure.

Bringing a branch into `next`, when the user asked for it: from the main checkout, not through a pull request, run `git merge <branch>` (a merge commit keeps the branch's own commits and their signatures), then push `next` and update the pull request of `next` (Pull Requests). Run the checks of Pull Requests first for what the branch changed. When the merge would touch files that are dirty in the main checkout, wait until their owners have committed; do not stash them. Merge only the branch the user named. The worktree and the branch stay until the user also says to remove them.

`remove` deletes that checkout. It refuses when the tree still has uncommitted work. Do not delete the directory by hand. A worktree made with `add` is removed with `./clowdy worktree remove <slug>` and its merged branch with `git branch -d <branch>`; a worktree the app made is removed by the user in the app. A branch that was not merged stays until it is merged or the user says to drop it.

A branch can be checked out in only one worktree. Do not switch another checkout onto it.

## Pull Requests

- A PR into `main` carries what `next` holds. An agent that pushes `next` (a chat working in the main checkout, or one the user asked to merge a branch) opens it and keeps it current, in every mode: when `next` holds work that `main` does not and no PR from `next` is open (`gh pr list --head next --base main`), open one (`gh pr create --base main --head next`); when one is open, update its title and description after you push work that changes what it holds (`gh pr edit`). Write the description in full, as the agent knows the work best: what changed in product terms, grouped by slice with its commit hashes, what was checked and what was not, and what the user should try. The user decides when to merge the PR and may explicitly ask an agent to merge it. Only the user closes it. A separate branch and PR for one chunk only when the user asks.
- No CI runs on a pull request: GitHub Actions minutes are kept for the app builds (Releases), so the checks below run on the machine before the push. Nothing stops a merge, so the author is the gate.
- A normal merge to `main` makes the revision eligible for Canary and refreshes the rolling Stable release PR once Desktop Canary succeeds. Only merging a Stable release changeset starts Stable publication and Cloud deployment.
- Merge with a merge commit: `gh pr merge <n> --merge`. The branch does not have to be rebased first: a merge commit has fewer conflicts to settle. Do not rebase-merge or squash: both drop the signatures of the branch's commits.
- After the merge of `next`, the branch stays: in the main checkout run `git fetch origin && git merge origin/main`, which fast-forwards `next` onto the merge commit when it has nothing newer.
- After the merge of a separate branch, remove its worktree and delete the branch, on `origin` and locally: `./clowdy worktree remove <slug>` (the app's own worktrees are removed by the user in the app), `git push origin --delete <branch>`, `git branch -d <branch>` (use `-D` only once `gh pr view <n>` says MERGED, when the branch was merged some other way than by a merge commit).
- Every action in `.github/workflows` is pinned to a commit SHA, with its release in a comment: `uses: actions/checkout@<sha> # v5.1.0`. To move one, resolve the new release tag to its commit and change both.
- Direct pushes to `main` are not part of the flow.

Before you push, choose checks proportional to the change and its risks. A small change can be verified with focused tests, lint, or a direct UI check; broader changes may need integrated checks. Report what ran and any material gaps. There is no CI gate, so use judgment rather than running the full suite for every edit.

When a broad affected check is warranted, run:

```
bunx turbo run build lint typecheck test --affected --concurrency=1
```

The concurrency limit keeps other package tasks from competing with the daemon test workers.

`lint` is Biome: it reports lint findings, formatting and import order, and only reports. `bun run lint:fix` in a package applies the fixes.

## Releases

**Prepare Stable release** runs automatically on `main` after **Release Canary desktop and Linux** or **Release Stable** succeeds, and keeps one rolling pull request on `stable-release/pending` up to date for the latest successful Desktop Canary. You can also run **Actions → Prepare Stable release → Run workflow** on `main` manually (or supply a full commit SHA to promote another tested revision from `main`).

A user's request to merge work into `main` also authorizes the agent to publish that merged revision to Stable. Carry the release through without asking for a second approval. If the user asks to stop at `main` or Canary, stop at that point.

1. Record the revision merged into `main` and follow its Canary and Stable preparation runs. Use the chat's CI follow mechanism to resume when an outstanding run finishes.
2. Review the rolling release PR. Check that the changeset pins the authorized revision, verify its publication targets, and read any checks or review comments. If the rolling PR points to a different revision, use **Prepare Stable release** with the authorized, tested SHA. If preparation finds no unpublished changes, report that result.
3. Merge the release PR with a merge commit, pinning its reviewed head with `gh pr merge <n> --merge --match-head-commit <sha>`. Follow **Release Stable** and report the publication result.

The generated PR records the exact tested source, the planned targets and the changes since the last published builds. Later commits in `main` stay out of that release. If the source requires a new desktop or mobile shell, the PR includes the corresponding package version bump. The workflow cannot open a PR until [release preparation permissions](apps/desktop/RELEASING.md#3-prepare-a-stable-release) are configured.

- **Desktop and Linux.** Compatible changes publish a desktop OTA and Linux packages. A change to the installed shell increments its patch version and publishes Mac and Windows installers with the compatible desktop bundle and Linux packages. After the shell is available, the same signed bundle also goes to Stable OTA.
- **Cloud.** Approved Stable releases with changes to server, web, shared packages, root lockfile/package manifest or Cloud deploy workflow deploy to `cloud.clowdy.app` from the pinned release revision. Manual dispatch on **Deploy Cloud** remains available on `main`.
- **Mobile.** Mobile Web OTA publishes independently to `mobile-ota`. Native input changes select Android or iOS shell builds with the unified ID `app.clowdy.mobile`. A shared shell version bump rebuilds every enabled platform. Android APKs and TestFlight receipts share the `mobile` prerelease. When both native shells and web OTA are approved, shells publish first so the OTA minimum shell version is available. See [Mobile releases](apps/mobile/RELEASING.md).
- **Canary.** Each push to `main` checks desktop, Linux and mobile web inputs. Canary publishes changes from that revision. Desktop Canary uses the latest compatible shell. Mobile Canary publishes web OTA to `mobile-ota-dev` inside the same mobile app and never builds APKs or TestFlight shells. Mobile OTA reuses `CLOWDY_OTA_*` and `CLOWDY_DEV_OTA_*` keys from `desktop-release`, while native signing uses `mobile-release`.

Use **Re-run failed jobs** on the same **Release Stable** run while its build artifacts are retained. The Windows test retry can reuse the successful Mac and Windows installers and the prepared bootstrap for up to three days. A test failure that needs a code change requires a new approved revision. Successful publications retain the current and previous builds in each channel. Git tags stay available after older release files are removed. When a version was allocated to a concurrent release, prepare a new PR from the updated `main`.
