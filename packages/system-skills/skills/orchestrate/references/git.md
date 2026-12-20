# Shipping

Load this when work is verified and ready for its configured Delivery step: commit, push, merge into target branch, or pull request.

Respect the chat's Delivery policy first:

- **Do not commit:** Leave verified changes uncommitted in the working tree. Do not commit, push, merge, or open a pull request unless the user explicitly asks.
- **Keep here:** Commit verified work on the current branch or worktree. Source Control `Sync after commit and merge` pushes commits to `origin` automatically when enabled; otherwise commits stay local unless the user explicitly asks to push. Do not merge or open a pull request unless asked.
- **Merge into target branch:** After checks and any enabled review pass, merge the worktree branch into the main checkout's active working branch without touching uncommitted files there. Stop and report if conflicts or dirty files block a clean merge.
- **Open PR:** Push the feature branch and open or update a pull request into the target branch (or project's default branch when rules are silent). Write a full description: what changed in product terms, how it was checked, what was not, and what the user should try. Only merge a pull request when `Merge when ready` (or explicit user instruction) authorizes it; never force-push, rewrite shared history, or merge into a protected release branch against project rules.

Whenever you create or own a pull request or merge request for this chat's work (even on a one-time user request), link it with `clowdy chat pr-link <https-url> --branch <branch>` (omit `--branch` if unknown); remove a mistaken or obsolete link with `clowdy chat pr-unlink <https-url>`. Never link unrelated PRs or MRs that the user only pasted for review or discussion.

If a push or pull request fails on credentials or network, report once and do not work around it.
