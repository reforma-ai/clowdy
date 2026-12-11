# Bound worktree comparison base

Implemented against backend 4d356e270, 2026-12-11, uncommitted renderer slice.

Added the finite chatComparisonBase HTTP operation for POST `/v1/spaces/:space/chats/:chat/worktree/comparison-base`, with only canonical expectedPlace, nullable expectedBase and baseBranch. selectedWorkspaceTransport exposes it through the existing native-shaped command method, accepting only workspace.setComparisonBase for the exact bound project/worktree. Other commands and root-folder updates are refused. It requires the negotiated capability and adapter, shares the Git mutation latch, checks retirement before/after dispatch and never retries.

expectedBase begins at the canonical binding's saved comparisonBase (null when unset). Only a confirmed successful response advances it to the returned normalized baseBranch. Failed or uncertain requests do not guess a new precondition. Missing capability on old peers leaves the selected action unavailable. Native/legacy root command behavior remains on its original path.

ComparisonBasePicker now selects the shared workspace transport for branch-list reads. The selected Changes sidebar offers the existing picker only for a bound worktree with comparison-base and branch-read capabilities. It reuses changeComparisonBase, generalized to accept either the native root or selected transport. Native remote-operation gating remains native-only; the selected path does not consult personal identity or global remote actions. After success, the existing helper refreshes and awaits the bound status read, updating comparison counts/branch state and the picker selection. Scope metadata itself stays immutable; the facade retains the latest confirmed saved-base precondition.

Checks:

- Desktop typecheck: exit 0 after correcting the command-input type import
- Scoped Biome on changed transport/facade/helper/picker/sidebar/test files: exit 0
- Locked affected Vitest selectedWorkspaceTransport.test.ts, ChangesTab.test.tsx and BranchPicker.test.tsx: exit 0, 125 tests in three files
- New facade test verifies wrong-worktree refusal without dispatch, exact expectedPlace, main-to-next-to-release preconditions, and retired-scope refusal without replay

No Electron, full suite, live host, restart, independent review, commit or PR. The picker was reused and native behavior exercised by existing tests; no real remote comparison-base UI/backend roundtrip was run. An external metadata change can cause the strict precondition to require a fresh binding rather than silently overwriting the new base.
