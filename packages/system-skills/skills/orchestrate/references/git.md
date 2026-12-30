# Shipping

Load this when work is verified and ready for its configured Delivery step: commit, push, merge into target branch, or pull request.

Respect the chat's Delivery policy first:

- **Do not commit:** Leave verified changes uncommitted in the working tree. Do not commit, push, merge, or open a pull request unless the user explicitly asks.
- **Keep here:** Commit verified work on the current branch or worktree. Source Control `Sync after commit and merge` pushes commits to `origin` automatically when enabled; otherwise commits stay local unless the user explicitly asks to push. Do not merge or open a pull request unless asked.
- **Merge into target branch:** After checks and any enabled review pass, merge the worktree branch into the main checkout's active working branch without touching uncommitted files there. Stop and report if conflicts or dirty files block a clean merge.
- **Open PR:** Push the feature branch and open or update a pull request into the target branch (or project's default branch when rules are silent). Write a full description: what changed in product terms, how it was checked, what was not, and what the user should try. Only merge a pull request when `Merge when ready`, your Delivery policy or an explicit user instruction authorizes it; never force-push, rewrite shared history, or merge into a protected release branch against project rules.

## A repository that uses the Clowdy GitHub App

Some repositories are reached through the Clowdy GitHub App. Type plain `git push`, `git pull` and `git fetch` there too: Clowdy runs them, for the current branch and `origin` only, and says so when it refuses another form. `gh` has no access to them, so open the pull request with `clowdy git pr-create --title "<title>" --body-file -` (add `--base <branch>` or `--draft` when needed) after pushing. It prints the address and links it to the chat. Everywhere else use `gh` or `glab`.

## Screenshots in a pull request

When a pull request on GitHub changes what users see and you already have screenshots from checking it, put them in its description. Do not start the app or take screenshots only for this.

1. **Choose:** one to four images that show the result, or a before and after pair. Open each one first: it is published with the pull request, to everyone when the repository is public. Leave out an image that shows secrets, personal data, private chats or another project, and prefer fixture data.
2. **Attach:** reference the local file in the body where it belongs, `![The clone dialog with the new default folder](/tmp/clone.png)`, and pass the same path: `gh pr create --title "<title>" --body-file pr.md --attach /tmp/clone.png` (repeat `--attach` for each file). `gh` uploads it and puts the address in place of the path. `gh pr edit <n> --attach '/tmp/clone.png#<alt text>'` adds one at the end of the existing description. When you rewrite a description, start from the current one and keep its image addresses.
3. **Check:** when the command fails, see whether it printed an address before you try again: the pull request may exist with only some of the images. Read the body back and make sure no local path is left in it.

`--attach` needs `gh` 2.99 or newer, write access to the repository, and GitHub.com or GitHub Enterprise Cloud. Where it is missing or refused, and with `clowdy git pr-create`, open the pull request without images and say so in your report. Never commit screenshots to the repository or upload them to another site for this.

## Merging a pull request

With `Merge when ready` on, Clowdy messages you when a linked pull request looks ready. It never merges the PR itself, so the merge and what follows are yours:

1. **Before:** read the PR and its comments again, and hold the merge if one asks for it. Make sure the checks you expect have run, not only that none failed, and wait for any that have not started. Review commits you do not know and correct the description.
2. **Merge** the way the project's rules say (merge commit, squash or rebase), pinned to the commit you checked: `gh pr merge <n> --merge --match-head-commit <sha>` (or `--squash`, `--rebase`), or `glab mr merge <n> --sha <sha> --auto-merge=false --yes`. Never bypass branch protection or a required approval. If the merge is refused, report why and stop.
3. **Let Clowdy follow what it starts:** end your turn. You get one message when all of it has ended, or when it started nothing ([Following CI](#following-ci)). When your prompt says that CI wakes are off or come for failures only, or you need the end of one run before the others, find the runs of the merge commit (`gh run list --commit <sha>`, on GitLab `glab ci list --sha <sha>`; a run may take a minute to appear) and hand each one that matters to `clowdy chat ci-follow <run url>`. Check deployments, releases and published packages once the runs ended. Investigate a failure, then fix it with a new PR or report it.
4. **Finish the release:** when the project needs another PR to release, such as the version PR of Changesets, link it with `clowdy chat pr-link` and take it through the same steps. Do the project's other steps after a merge, such as updating branches. Leave a step the project's rules give to the user to them, and say so.
5. **Report** what was merged, what ran after it and how it ended.

Follow the same steps when the user asks for a merge once.

## Following CI

Never sit in a turn watching CI or waiting for somebody to merge (`gh run watch`, `gh pr checks --watch`, `glab ci status --wait`, a sleep loop), and leave no such command or loop in the background. Clowdy reads it for you, shows the user its live progress in the chat, and messages you with the result and the failed log lines when it ends:

- **What your push of a branch starts**, on any branch and without a pull request, is shown without asking. You get a message only when it fails, with Autopilot off too. A script or a merge that pushes counts as well, the push of a tag does not.
- **A workflow run or a GitLab pipeline** whose result you need to go on, or that no push of yours started (a release by tag, a deploy started by hand): `clowdy chat ci-follow <run url or id>`. It is read at once, so a mistake shows immediately. The user sees all runs of one commit as one card.
- **The checks of a linked pull request** are shown without asking, and under Autopilot you are told how they end. After a push whose result you need, say so with `clowdy chat ci-follow <pull request url>`: it works with Autopilot off too, and also tells you when no checks started or the pull request was closed meanwhile.
- **The merge of a linked pull request**, by you, the user or anybody else, wakes the top-level chat once: when everything that the merge started has ended, with how it ended, or some minutes after a merge that starts nothing. So when work waits for the user's merge, tell the user what you wait for and end the turn, and do the steps after the merge when you are woken. You are not woken in a chat that has rested for more than a day, or when your prompt says that CI wakes are off or come for failures only (then only a failure after the merge wakes you): ask the user to write to you once it is merged.

Then do other ready work or end the turn, telling the user what you wait for. A final result comes back from the command itself and brings no message. After you start failed jobs again with `gh run rerun` or `glab ci retry`, follow the run again. A GitLab pipeline that stops at a manual job counts as ended: the message names that job, and starting it is the user's decision. `clowdy chat ci-unfollow <run or pull request>` ends your wait when the result no longer matters. The checks of a linked pull request stay on the chat, and Autopilot still tells you of them and of the merge, until you unlink it.

## Linking and failures

Whenever you create or own a pull request or merge request for this chat's work (even on a one-time user request), link it with `clowdy chat pr-link <https-url> --branch <branch>` (omit `--branch` if unknown); remove a mistaken or obsolete link with `clowdy chat pr-unlink <https-url>`. Never link unrelated PRs or MRs that the user only pasted for review or discussion.

If a push or pull request fails on credentials or network, report once and do not work around it.
