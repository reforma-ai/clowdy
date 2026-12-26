# Choose the primary Sync action by branch protection

Feature `CLO-904`. See [research](research/index.md).

- [x] `CLO-905` Read branch protection from GitHub and GitLab using the existing access path. Return the branch name, its protection when known, whether it has a local ref, and the forge default branch when known. Older daemons and lookup failures can omit the facts. Commit `4dba4bf5e`.
- [x] `CLO-906` Recommend Generate PR or MR for a protected target or the known default when protection is unknown. Recommend Merge into base for an unprotected or verified local-only target with a local ref. Preserve ordinary Sync when updates are required, the commit comparison is empty, or a request is already open. Show Pull & Push with the outgoing count when the upstream diverges. Preserve menu actions and the existing generation and merge-preview flows.

## Verification

- Daemon: 120 tests passed across `git-pull-request`, `github-native-mode`, and `gitlab-merge-requests` before the final ref identity fix. After that fix, 17 focused provider and ref resolution tests passed, including both ambiguous ref cases. Daemon typecheck and changed-file lint passed.
- Renderer: `ChangesRemote.test.tsx` and `changesActions.test.ts` passed 247 tests on the feature changes over `d4af79328`. The merge preview case passed again after its subtitle was adjusted. The app typecheck and changed-file lint passed.
- The live app and live GitHub or GitLab repositories were outside verification. Delivery stays on `clowdy/dev`.
