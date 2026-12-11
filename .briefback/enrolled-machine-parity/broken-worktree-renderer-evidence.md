# Unavailable worktree retention and retry

2026-12-11 independent renderer preparation after comparison-base 173404ca9. No commit/PR; no backend/main/protocol semantics changed.

Current binding source conflates missing mapping/native records and missing on-disk directories into `state: missing`. The renderer cannot truthfully label every such result “directory removed”, particularly on first open. Requested a distinct directory-missing binding/main status and safe canonical metadata on the coordination board; no such contract was present at this slice's final source check. Existing native WorktreeRow/worktreeMark already keeps missing rows visible as Missing on disk, disables unavailable actions and retains its existing removal surface.

Implemented the independent retention/retry path:

- useRoutedWorkspace retains only the last verified canonical machine ID/path for the exact connection/backend/account/machine/Space/chat selection when a later unavailable status withdraws its target. It retains no transport in that metadata and never substitutes a root/local place
- Missing state with known location shows the worktree-unavailable title, last known location and restore-directory/check-mapping guidance. It does not infer a removed directory from ambiguous missing status
- Chat selection and transcript records are not modified. The panel stays available with Retry; no chat/worktree archive/delete is initiated
- Retry creates a fresh request and closes the old adapter. Pending/not-ready states also allow deliberate retry while retaining their existing automatic retry behavior
- Location metadata never crosses a different selection key and is cleared on revocation. Missing-directory failure does not invoke draft purging, preserving existing dirty-draft lifecycle

Checks: desktop typecheck exit 0; scoped Biome on three changed renderer files exit 0; locked useRoutedWorkspace.test.tsx + SidePanel.test.tsx exit 0, 49 tests. New hook test exercises connected→missing, target withdrawal with retained location, retry→connected, and no metadata leakage to another chat.

Remaining dependencies: distinct directory-missing status/descriptor from backend through main for first-open broken labeling, and propagation/rebinding when an already-connected directory disappears. Native removal contract is still needed before mounting existing archive/delete/exact-affected-chat confirmation against a remote worktree. No speculative removal route or automatic repair was added. No Electron, full suite, live host or restart.
