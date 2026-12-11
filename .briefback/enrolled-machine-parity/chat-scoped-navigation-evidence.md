# Chat-scoped renderer navigation

Implemented in the parent shared worktree on 2026-12-11. Starting assignment named `2aac086b0`; the shared checkout was at `284c1fb5ec3f1a27b65262568db79ee8b4ba73fb` during verification, with concurrent backend/main changes present. No commits, restarts, live hosts or full-suite runs were performed by this thread.

The existing Agents grid lists readable backend chats alongside local entries for a linked project. Worker-reported chat links suppress duplicate routed entries when their actual local chat is present. Routed keys carry connection, backend, account, Space, chat and machine identity; no local project, folder or worktree IDs are fabricated. Rows name the machine and show its online/provisioning state. Local and draft selection clear routed identity; navigation history captures and restores it.

The existing actor-aware SharedHistory transcript is embedded in the Agents content area for routed selections. It retains visibility controls, attributed messages, backend replies and machine-content restrictions. A removed selected chat does not fall through to another chat or a new-chat form. Account, connection or Space changes make the selection unavailable. The existing backend-only Space screen and explicit shared view remain available.

Local workspace panels and browser/side-chat overlays are unmounted while a routed identity is selected. Local quick search is disabled there. Workspace activation remains dormant until independent transport binding exists. The sidebar can still read local project/worktree metadata for its local rows; those records are never presented as the routed chat's workspace.

## Checks

- Initial focused Vitest run: 324 tests passed across UiStore, SharedHistory and Agents Screen (exit 0)
- Desktop `bun run typecheck`: passed (exit 0), including scripts. An earlier attempt failed in concurrent backend sessions code; the subsequent check passed
- Desktop `bun run lint`: passed (exit 0); four informational regex findings in an unrelated browser-observation fixture were left untouched
- Biome on all eight owned renderer files: passed (exit 0)
- `git diff --check`: passed (exit 0)
- Final focused rerun: 325 tests passed across the same three suites (exit 0, 41.03 seconds), including the added embedded selection test

Added navigation coverage to UiStore's existing suite and embedded selection coverage to SharedHistory's existing suite. The latter verifies that an explicit routed chat is read without mounting another sidebar or falling through to the first chat, including after the selected chat disappears. Existing Screen tests cover local selection and draft navigation.

An independent reviewer inspected the renderer diff and callers. Findings about local unread marking, J/K row coverage, missing-chat auto-start and quick search were fixed before the final rerun.

## Remaining integration work

Independent binding/transport composition must consume `ProjectUi.routedChat`, resolve the authorized canonical worker place and mount scoped workspace state. RootStore's existing `sharedChatsShown` getter still describes the older shared screen; any consumers outside Shell that need routed identity should be updated by the integration owner. Shell currently guards workspace rendering and quick search directly.

No actual Electron, visual layout, remote machine, revocation/reconnect, two-machine workspace or packaged-platform acceptance was run. The focused tests do not establish full workspace parity. Unlinked project behavior and backend/main/protocol files were not changed by this thread.
48c5c12db76a317ffea5fccc10387b1a70b40d5fe783e5d9a9334d3b38d9405b  apps/desktop/src/renderer/features/agents/AgentList.tsx
8147f83b17ba78d10fbe180af7b8d3c70a250f0ae969b659c9bbef686ad04715  apps/desktop/src/renderer/features/agents/Screen.tsx
2299ed74c9e115b067d36c3813000df181e3c0f0444f8fc9858502550cf21188  apps/desktop/src/renderer/features/backends/routedChats.ts
f7254c2cac2184273ca911ded99cf688cc26288f5a7a799e60d95ca131481bb3  apps/desktop/src/renderer/features/backends/SharedHistory.tsx
fa8f4deb4b3da3ad84bcd1b9e9e941ef3e915fbd12ddf074bc0577abba479cfc  apps/desktop/src/renderer/features/backends/SharedHistory.test.tsx
3ab79a0d1730324e72e2b0fa889fe8f9d15d26c5541406defa506af06cf6af2c  apps/desktop/src/renderer/stores/UiStore.ts
4cb2a99cf38dd745cf1dc552f91281fe208564ce34903a99b982ae305811d3aa  apps/desktop/src/renderer/stores/UiStore.test.ts
ea8dcd5da32e9d4b5c6ec9e1c96a2d3102421f9893328fb9b26eb737ea4ab4a4  apps/desktop/src/renderer/shell/Shell.tsx

## Parent integration

Persisted the routed navigation tuple alongside local selection, validating its shape on load and clearing it when returning to a local chat or draft. Stored IDs remain a navigation hint only; canonical backend/account and workspace authorization are checked before use. The existing routed selection test now exercises reconstruction in a new UiStore. Final parent rerun: 99 UiStore tests passed, desktop typecheck and scoped Biome/diff checks passed. The broader 325-test run preceded this persistence fix; no Electron acceptance yet.
