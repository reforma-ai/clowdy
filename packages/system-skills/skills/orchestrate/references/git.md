# Shipping

Load this when work is verified and ready for its configured Delivery step: commit, push, merge into target branch, or pull request.

Respect the chat's Delivery policy first:

- **Do not commit:** Leave verified changes uncommitted in the working tree. Do not commit, push, merge, or open a pull request unless the user explicitly asks.
- **Keep here:** Commit verified work on the current branch or worktree. Source Control `Sync after commit and merge` pushes commits to `origin` automatically when enabled; otherwise commits stay local unless the user explicitly asks to push. Do not merge or open a pull request unless asked.
- **Merge into target branch:** After the required checks and review, merge the worktree branch into the main checkout's active working branch without touching uncommitted files there. If the target rejects direct pushes or is the repository's protected base branch, follow the protected-target fallback in the current prompt. A rule that only forbids deletion or force-pushes does not trigger that fallback. Stop and report if conflicts or dirty files block a clean merge.
- **Open PR:** Push the feature branch and open or update a pull request into the target branch (or project's default branch when rules are silent). Write a full description: what changed in product terms, how it was checked, what was not, and what the user should try. Only merge a pull request when `Merge when ready`, your Delivery policy or an explicit user instruction authorizes it; never force-push, rewrite shared history, or merge into a protected release branch against project rules.

## A repository that uses the Clowdy GitHub App

Some repositories are reached through the Clowdy GitHub App. Type plain `git push`, `git pull` and `git fetch` there too: Clowdy runs them, for the current branch and `origin` only, and says so when it refuses another form. Open a pull request with `clowdy git pr-create --title "<title>" --body-file -` (add `--base <branch>` or `--draft` when needed) after pushing; it prints the address and links it to the chat. List pull requests with `clowdy git pr-list` (add `--head`, `--base`, or `--state` when needed). Comment on one with `clowdy git pr-comment <url-or-number> --body-file -`. Merge a pull request through Clowdy's GitHub access with `clowdy git pr-merge <url-or-number> --method <merge|squash|rebase>` (add `--sha <full sha>` to pin the reviewed commit, required when Merge when ready is on). Start a GitHub Actions workflow that allows manual runs with `clowdy git workflow-run <workflow> --ref <branch>` (add `--input key=value` as needed). Otherwise follow the GitHub or GitLab command in the merge message.

## Screenshots in a pull request

When a GitHub pull request changes the interface and you already have screenshots of it, put one to four in the description. Look at each first: they become as public as the repository, so leave out secrets, personal data and other projects. Write `![alt](/tmp/a.png)` in the body and pass `--attach /tmp/a.png` to `gh pr create` or `gh pr edit` (`gh` 2.99+), which replaces the path with the uploaded address. If it fails, check whether the pull request was created before you retry. Where `--attach` is not available, go without images and say so; never commit screenshots for this.

## Merging a pull request

With `Merge when ready` on, Clowdy messages you when a linked pull request looks ready. Review the PR, use the merge command from the message, and follow what the merge starts.

1. **Before:** read the PR and its comments again, and hold the merge if one asks for it. Make sure the checks you expect have run, not only that none failed, and wait for any that have not started. Review commits you do not know and correct the description.
2. **Merge** the way the project's rules say (merge commit, squash or rebase), pinned to the commit you checked. Use `clowdy git pr-merge <url> --sha <sha> --method merge` (or `--method squash`, `--method rebase`) when told to use Clowdy's GitHub access. For native access use `gh pr merge <n> --merge --match-head-commit <sha>` (or `--squash`, `--rebase`), or `glab mr merge <n> --sha <sha> --auto-merge=false --yes`. Never bypass branch protection or a required approval. If the merge is refused, report why and stop.
3. **Let Clowdy follow what it starts:** follow the [CI wake policy](#following-ci) and end your turn. If you need a completion message that policy will not send, find the runs of the merge commit (`gh run list --commit <sha>` or `glab ci list --sha <sha>`) and hand each relevant run to `clowdy chat ci-follow <run url>`. Check deployments, releases and published packages once the runs end. Investigate a failure, then fix it with a new PR or report it.
4. **Finish the release:** when the project needs another PR to release, such as the version PR of Changesets, link it with `clowdy chat pr-link` and take it through the same steps. Do the project's other steps after a merge, such as updating branches. Leave a step the project's rules give to the user to them, and say so.
5. **Report** what was merged, what ran after it and how it ended.

Follow the same steps when the user asks for a merge once.

## Following CI

Never sit in a turn watching CI or waiting for somebody to merge (`gh run watch`, `gh pr checks --watch`, `glab ci status --wait`, a sleep loop), and leave no such command or loop in the background. Clowdy shows live status in the chat. The current CI wake policy controls unsolicited notifications.

- **What your push of a branch starts** is shown without asking, even without a pull request. Automatic push notifications are for failures when CI wakes are enabled. A script or a merge that pushes counts as well. A tag push does not.
- **A workflow run or a GitLab pipeline** whose result you need to go on, or that no push of yours started (a release by tag, a deploy started by hand): `clowdy chat ci-follow <run url or id>`. It is read at once, so a mistake shows immediately. The user sees all runs of one commit as one card.
- **The checks of a linked pull request** are shown without asking. The CI wake policy allows all completion notifications, failures only, or none. Use `clowdy chat ci-follow <pull request url>` when a completion message is needed regardless of that policy. It also reports if no checks started or the pull request was closed meanwhile.
- **The merge of a linked pull request** can wake the top-level chat after the checks it starts end, or after a short delay if it starts none. With failure-only wakes, only a failed post-merge run wakes the chat. With wakes off or a chat idle for more than a day, ask the user to write once it is merged if the merge is needed to continue.

Then do other ready work or end the turn, telling the user what you wait for. A final result comes back from the command itself and brings no message. After you start failed jobs again with `gh run rerun` or `glab ci retry`, follow the run again. A GitLab pipeline that stops at a manual job ends the wait and names the job. Deciding whether it may run belongs to the user. `clowdy chat ci-unfollow <run or pull request>` ends the explicit wait. Linked checks and policy-based notices stay until you unlink the pull request.

## Linking and failures

Whenever you create or own a pull request or merge request for this chat's work (even on a one-time user request), link it with `clowdy chat pr-link <https-url> --branch <branch>` (omit `--branch` if unknown); remove a mistaken or obsolete link with `clowdy chat pr-unlink <https-url>`. Never link unrelated PRs or MRs that the user only pasted for review or discussion.

If a push or pull request fails on credentials or network, report once and do not work around it.
