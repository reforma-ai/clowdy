# Background Git sync

Feature task: CLO-1277. [Research](research/index.md)

## Decisions

- The scheduled sweep pulls the tracked branch of the same name on origin, then merges the configured base when conflict-free.
- The existing Sync switch enables the scheduled push. A conflicting base merge may be skipped while a safe push proceeds. A conflicting upstream merge prevents the checkout cycle from proceeding.
- Background pushes use an explicit fast-forward refspec with an exact remote-tip lease on a published branch. The repository default branch stays pull-only in the background.

## Stage 1. Daemon behavior

Task: CLO-1279.

- [x] Update the sweep in `apps/daemon/src/maintenance/worktreeAutoUpdate.ts` and cover the changed outcomes in `apps/daemon/test/worktree-auto-update.test.ts`.
- [x] Check upstream divergence, base conflicts, push eligibility, and safe refusal against temporary Git remotes.

## Stage 2. Settings and release notes

Task: CLO-1278.

- [x] Explain scheduled pull, merge, and push in the Source Control settings translations and the changelog.
- [x] Verify the final daemon and settings changes and record the delivery result.

## Verification

The focused background update suite passed all 22 cases on temporary Git repositories. Daemon TypeScript and Biome checks passed. Independent review findings on deleted refs, distinct push endpoints, tracking refs, and the remote default were addressed and verified. Checks ran on the local `next` checkout without running a background cycle on a user repository.
