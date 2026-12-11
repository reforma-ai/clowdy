# Selected-workspace managed stashes

Implemented after backend 827121bbc, 2026-12-11, uncommitted. Existing native UI and backend policy retained.

Added finite HTTP adapters for negotiated stash inspect/restore/delete and mapped native-shaped listGitStashes/getGitStashDiff/getGitStashFile/restoreGitStash/deleteGitStash in selectedWorkspaceTransport. Inspection always posts stash-inspect with strict canonical expectedPlace plus list/files/file action and immutable branch/OID/path fields. It never invokes native recovery-list behavior or stash-recover. Mutation dispatch reads fresh authorized status, pins expectedHead, and sends exact branch/OID plus expectedPlace. Central selected-place/capability/retirement guards and shared mutation latch remain in force; no root/native fallback or retry was added.

The selected Changes sidebar mounts existing BranchStashEntry and uses existing BranchStashes cache/hook and StashDialog, file diff renderer, restore action and destructive delete confirmation. The shared hook accepts the existing explicit workspace override for standalone composition. Missing inspect capability hides the entry and performs no read. Restore/delete buttons and confirmation callbacks have individual capability/availability checks, while the facade independently checks dispatch authority. Old peers missing these capabilities remain disabled; undefined/native context preserves existing native behavior.

Explicit recovery is deliberately not exposed in this slice. Inspect is side-effect-free; interrupted recovery remains an explicit future user action rather than being triggered by opening the sidebar or dialog.

Checks:

- Desktop typecheck: exit 0 after final test annotations
- Scoped Biome on changed transport/facade/shared stash UI/hook/sidebar/test files: exit 0
- Locked affected Vitest selectedWorkspaceTransport.test.ts, BranchStashes.test.ts, ChangesView.workspace.test.tsx and httpTransport.test.ts: exit 0, 56 tests in four files
- Added facade test checks canonical list/files/file inspection with no mutation call, explicit restore/delete bodies with fresh HEAD/exact OID, and retired deletion refusal without replay

No Electron, restart, live host, full suite, additional review, commit or PR. Actual remote stash dialog interaction and recovery of an interrupted snapshot were not exercised; recovery is not exposed. HTTP stash adapter behavior is typechecked and uses the existing one-shot request primitive; the new facade test mocks the adapter and does not claim a live backend roundtrip.
