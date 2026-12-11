# Stage 3 renderer activation review

Base 0401b3160 + uncommitted renderer paths (concurrent main/shared/backend edits present). Independent read of the diff; reviewer is a single agent.

## Checked (source inspection plus existing tests)
- Open workspace: only owner/granted access, bridge with `connectEnrolled`, not the local This computer row, not already selected; offline disabled; old shell hides it, bridge errors surface as toasts.
- `openEnrolledWorkspace`: rechecks connection (status, backend, user, url) before and after a directory refresh, rejects a changed selection, offline, directory error, lost access; sends only connectionId and machineId.
- Retry on a failed selection uses the same path; account mismatch is rejected; disconnect is unchanged.
- `sameDaemonSelection`: same mode and full tuple only; enrolled without a selection never matches; other changes reload. SSH activeId change reloads. Boot seeding comes from trusted config, URL cannot set mode; canonical local Spaces disabled for enrolled mode; `remote` guard follows `enrolled`.
- SSH and local paths untouched.

## Fixed
- `features/remote/EnrolledSelection.tsx`: Retry workspace could be pressed repeatedly while a request ran; now disabled while pending.

## Results
`bun run test -- src/renderer/features/remote src/renderer/features/backends/MachinesPage.test.tsx src/renderer/daemon/config.test.ts` exit 0 (13 files, 205 tests); `bun run typecheck` exit 0; Biome check on the changed file clean.

## Not checked
No live host, app restart, Electron visual check, full suite, commit or PR. Root boot seeding/onDaemonChange reload remain source-inspected only (root.ts runs at import, no unit test). No new test for the retry guard.

## Parent follow-up

Added the pending retry regression to EnrolledSelection.test.tsx using the canonical fixture account and an outstanding bridge promise. After the initial press, the Retry button remains disabled until the promise resolves. On dcc99c52d with activation and concurrent main work, the focused EnrolledSelection test file exited 0 (2 tests); scoped Biome exited 0. Earlier 205-test review is retained; actual integrated Electron activation remains unverified.
