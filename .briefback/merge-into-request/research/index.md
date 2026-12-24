# Merge into request actions

`BranchMergeDialog` previews a source and destination at fixed commits. `usePullRequestCreation` already verifies the source and any push before creating a request. The daemon currently resolves only the active comparison base in both creation backends. Reuse provider branch reads for protection and the published destination snapshot. Carry a distinct explicit-target request mode so picking a merge destination does not write the folder or worktree base. The new renderer uses explicit destination metadata as a capability signal from the daemon.

The request flow compares the selected destination to its published tip, preserves duplicate-request checks, and refuses a moved destination. Tests use the existing daemon and app fixtures and do not create real pull requests or merge requests.
