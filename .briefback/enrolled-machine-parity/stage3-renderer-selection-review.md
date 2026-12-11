# Renderer selection review

## Assessment

The enrolled selection uses the remote guard for local folder dialogs and canonical local Space creation, retains a separate SSH identity, and resolves the name only for the selected connection, backend, account and machine. Missing or stale directory identity falls back to Enrolled machine. Existing recovery offers navigation to Machines and disconnect to this computer without SSH controls. Browser downloads remain device-local; other direct local folder use found by search is guarded or test code.

Fixed the chat machine picker to use the canonical selected name and its safe fallback. Added a picker regression covering the selected name and mismatched account. Replaced the interrupted enrolled selection's nested Settings card in the shell with the existing banner presentation, including the failure or reconnect reason and Machines navigation. Existing recovery card retains the disconnect action. No broader refactor was warranted.

## Checks

Tested HEAD `2892ab5a5333c6d72f92d5c0c4a61ec40addc0df` on macOS with uncommitted renderer selection files listed in `stage3-renderer-selection-evidence.md`, plus `features/chats/MachinePicker.tsx` and its test and the banner review fix. Concurrent uncommitted main remote lifecycle, shared remote types, daemon workspace actions, protocol and plan changes were present. No changes made here outside the assigned renderer paths and this report.

From `apps/desktop`, `clowdy with-lock tests -- bun run test -- src/renderer/features/remote src/renderer/shell/Unreachable.test.tsx src/renderer/features/backends/MachinesPage.test.tsx src/renderer/features/chats/MachinePicker.test.tsx` exited 0: 13 files, 204 tests. An earlier run failed one new test because its mock account update also removed the picker; the setup was corrected. `bun run typecheck` exited 0 and `bun run lint` exited 0 with four existing informational regex escape findings. These ran before the final test-only setup adjustment.

No dedicated regression test exercises the enrolled banner rendering; shell visual acceptance remains necessary. No live app, actual connection, runtime activation, full suite, restart, commit or PR. Concurrent changes can invalidate checks; repeat on the final integrated revision.

## Parent integration

Added the dedicated enrolled banner regression to the existing RemoteChrome suite: selected unsupported/failed machine uses the shell status strip and opens Machines, without a modal or a duplicate daemon banner. On d27404d4d with the reviewed renderer diff and concurrent backend/main work, reran the 13 scoped renderer files: exit 0, 205 tests passed. Desktop typecheck and scoped Biome on 14 files exited 0. Physical Electron visual acceptance remains open.
