# Selected-workspace dirty branch switching

Implemented against dirty-switch backend 306396e99, 2026-12-11, uncommitted. Unrelated CHANGELOG merge conflict was left untouched.

Added the finite negotiated chatSwitchDirty HTTP adapter for POST `/v1/spaces/:space/chats/:chat/git/switch-dirty` with expectedPlace, expectedHead, targetCommit, branch and dirtyPolicy only. It uses the existing one-shot request primitive, with no write replay or local fallback.

selectedWorkspaceTransport now selects chat-git-switch-local for ordinary clean calls and chat-git-switch-dirty for explicit Leave/Carry calls. A create parameter or invalid policy is refused before dispatch. Branch-list inspection still requires an existing local branch; remote-only targets and create-and-switch remain outside this route. Existing canonical project/folder/workspace, capability, mutation latch and retired-response guards remain.

On the initial dirty selection, the facade checks the dirty capability/adapter, records the current HEAD and exact previewed local target tip, then returns the native dirty_choice_required TransportError. Existing BranchSwitch and DirtyChoiceForm display Leave/Carry without renderer-specific UI. Confirmation consumes those original pinned revisions, allowing the backend to reject changed HEAD/tip while the form was open. Clean calls continue through the prior local-switch route; older peers lacking dirty capability receive the commit/discard refusal rather than a choice they cannot execute. Native/local transport behavior is unchanged.

Partial native stash/save/switch/restore failures remain typed TransportErrors so BranchSwitch retains its stashHint/failure UI and refresh behavior. The facade does not convert an ordinary 409 partial failure into a retry, and the pinned choice is consumed once.

Checks:

- Desktop typecheck: exit 0 for implementation before new test additions
- Scoped Biome on four changed desktop files: exit 0
- Locked affected Vitest selectedWorkspaceTransport.test.ts, BranchSwitch.test.ts, BranchPicker.test.tsx and httpTransport.test.ts: exit 0, 117 tests in four files
- Added both Leave and Carry cases through real BranchSwitch plus facade: initial selection dispatches no mutation, existing choice is populated, changing HEAD during confirmation does not replace the pinned precondition, one dirty mutation is sent, and native partial-failure stash preservation hint is retained

No Electron, full suite, live host, restart, independent review, commit or PR. Real remote dirty switch and rendered routed Leave/Carry have not been exercised end to end; existing native picker tests cover the shared confirmation UI. Backend admission is covered by its separate evidence.
