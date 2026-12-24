# Sync recommendations research

`RemoteMenu.tsx` currently starts from `syncButton` and replaces Fetch with a local merge recommendation only for worktrees. `isProtectedBranch` compares against the configured folder base and cannot verify host protection. `CreatePullRequest.tsx` already guards generation, verifies the exact push destination, and rechecks the selected base before creation. `BranchMergeDialog.tsx` already previews merges into the selected local branch.

The daemon's `PullRequests` and `NativePullRequests` resolve the same repository and credentials used for PR discovery. Native GitLab delegates to `GitLabMergeRequests`. The repository branch responses expose protection on [GitHub](https://docs.github.com/en/rest/branches/branches#get-a-branch) and [GitLab](https://docs.gitlab.com/api/branches/#retrieve-a-repository-branch). Unknown protection must stay distinct from unprotected. `GitPullRequestInfo` can carry optional branch facts without changing older consumers.

An open PR or MR stays in its existing list below Sync. The primary action remains regular Sync while it is open. No live forge access or visual check is required for the focused tests, which use provider fixtures and renderer transports.
