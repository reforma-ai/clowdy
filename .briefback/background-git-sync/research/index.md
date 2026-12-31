# Background Git sync research

Task: CLO-1277.

The daemon's `WorktreeAutoUpdate` fetches origin once per repository and updates clean, idle checkouts on the Smart mode schedule. The main checkout on its configured base follows origin. Other checkouts merge their configured comparison base using a `git merge-tree` preflight. The background sweep has no upstream pull for feature checkouts and never pushes. Interactive Sync in `git/remote.ts` can leave merge conflicts for the user, so the scheduled flow needs the maintenance service's checks.

`db/appSettings.ts` provides the existing Git Auto Sync switch. `github/gitTransport.ts` owns remote routing and authentication. The maintenance service already takes checkout and repository write locks and emits `git.changed`. `test/worktree-auto-update.test.ts` exercises the sweep with real Git repositories.

Verify upstream and base integration, both conflict paths, dirty or busy checkout skips, the Sync switch, and remote push refusal through temporary bare repositories. No live user repository is needed for verification.

The user chose the existing Sync switch for background pushes and allows a safe push after skipping a conflicting base merge.
