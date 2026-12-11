# Routed branch UI preparation

2026-12-11, uncommitted. The requested branch-create/delete/clean-switch implementation contract was not yet available in protocol source. The concurrent local Git/worktree contract document explicitly labels its operation table as proposed and unimplemented. Posted the exact-contract request on the shared board. No speculative transport methods, capability names or backend policy were added.

Prepared two renderer pieces:

- BranchPicker now delegates its existing native UI to exported BranchPickerView. The native wrapper still supplies useBranchSwitch, root transport and the existing deletion confirmation unchanged. The view accepts an explicit place-scoped BranchSwitch and deletion-confirmation callback, and has no root transport/store hook. It retains the shared branch list, creation form, dirty-choice UI and confirmation lifecycle, with explicit observation for injected model updates
- routedBranchModel prepares a separate BranchSwitch from supplied native-shaped UI ports and canonical expectedPlace. It refuses missing/mismatched/retired binding, checks responses after retirement, and refreshes only the matching scope. Its switch port refuses dirty policies, combined create-and-switch, nonlocal branches, stale/loading status, dirty trees and merge/rebase state. No ports default to native/root transport

These pieces are intentionally not mounted in routed Changes or worktree controls, and no routed branch mutations are enabled. Final integration must supply the backend's actual negotiated operation adapter, canonical HEAD/tip preconditions and local-only deletion confirmation path once implemented. The existing native deletion dialog also refreshes native GitFacts; a routed caller must supply its scoped refresh instead of passing the root transport. Native dirty-switch/stash/remote-deletion policy must not leak through the reusable view.

One verification check, as requested: `bun run --cwd apps/desktop typecheck`, exit 0. Files formatted with Biome; no additional tests, lint gate, independent review, Electron, restart, live host, full suite, commit or PR. BranchPicker visual and interaction regressions remain untested beyond types in this preparation slice.

## Committed contract integration after cb9271b4b

Read the actual protocol shapes and chat-scoped-branches-evidence.md after backend commit cb9271b4b. Added Transport.chatBranchWrites and a finite HTTP implementation for POST branch-create, branch-delete-preview and branch-delete. Bodies pin copied expectedPlace; create pins expectedHead from the selected scope's GitStatus; delete carries previewed localCommit and optional localUnmerged only. Remote deletion/switchTo inputs are refused before dispatch, and no switch transport is exposed. Requests use the authorized session adapter without replay or local fallback.

Mounted RoutedBranchPicker in routed Changes using BranchPickerView, BranchSwitch and NewBranchForm in create-only mode. The exact negotiated create capability enables create; both delete-preview and delete capabilities are required for deletion. Read capability remains required. Branch row activation cannot switch, and remote/current-branch deletion is disabled. Missing capabilities fail closed.

Extended the existing local deletion dialog with optional scoped refresh, confirmation availability guard and canonical machine/worktree context. Routed preview hides origin deletion entirely and rejects previews requiring checkout changes. Native callers retain the existing defaults and root refresh. Routed confirmations recheck workspace availability at confirmation and transport dispatch, preserving expected-tip/unmerged confirmation from the native dialog. Refresh and branch reload stay on the issuing scope. Creation keeps machine-configured Git execution; no identity/network/PR path is added by these controls.

One check for this integration: `bun run --cwd apps/desktop typecheck`, exit 0. Biome formatting applied to changed files. No tests, additional review pass, Electron, full suite, app restart, live host, commit or PR. Rendered branch create/delete, remote/local transitions and confirmation retirement are not behavior-tested in this integration slice. Clean local switch remains unavailable because the backend does not advertise it; stash/worktree lifecycle remains outside this contract.
