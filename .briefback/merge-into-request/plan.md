# Offer pull requests from Merge into

Feature `CLO-907`. See the [research](research/index.md).

- [x] `CLO-908` Read the selected destination through the repository's existing provider access. Allow request generation against that explicit destination while validating head, destination and repository throughout the operation. Preserve the current comparison setting and the existing compare-based create contract. Commit `47e5cb4b9`.
- [x] `CLO-909` Offer Generate PR or MR as the primary action for a confirmed protected destination, and as an action in the split menu for regular published branches. Reuse existing request creation, attribution and error handling. Keep Merge from unchanged.

## Verification

- Daemon: 163 tests passed across the focused PR, MR and Git route suites before the final write guards. After the guards were added, 15 focused cases passed, including the fixed source commit, changed origin and stale local destination. Three provider lookup checks passed after the final read optimization. Daemon typecheck and changed-file lint passed.
- App: 188 tests passed in `ChangesRemote.test.tsx`. After tightening assertions, the five destination cases and two focused transport tests passed again. App typecheck and changed-file lint passed.
- The checks used fixture providers and repositories. The live app and live forges were not used. Delivery stays on `clowdy/dev`.
