# Shipping

Load this when work is verified and ready for its configured Delivery step: commit, push, merge into target branch, or pull request.

Respect the chat's Delivery policy first:

- **Off / Keep here:** Commit verified work on the current branch or worktree only. Do not push, merge, or open a pull request unless the user explicitly asks for that specific action once.
- **Push:** Commit verified work and push the current branch to its remote. Do not open a pull request or merge unless asked.
- **Merge into target branch:** After checks and any enabled review pass, merge the worktree branch into the main checkout's active working branch without touching uncommitted files there. Stop and report if conflicts or dirty files block a clean merge.
- **Open PR:** Push the feature branch and open or update a pull request into the target branch (or project's default branch when rules are silent). Write a full description: what changed in product terms, how it was checked, what was not, and what the user should try. Only merge a pull request when `Merge when ready` (or explicit user instruction) authorizes it; never force-push, rewrite shared history, or merge into a protected release branch against project rules.

If a push or pull request fails on credentials or network, report once and do not work around it.
