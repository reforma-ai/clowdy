# Group new default folders by Space

Feature task `CLO-1160`. [Research](research/index.md).

New defaults use a readable parent named for the Space under the selected device's configured projects directory. The device saves the parent by backend and Space ID so same-name Spaces use separate parents and renames retain the assigned parent. Existing bindings, discovered checkouts and explicit destinations retain their existing behavior.

## Stage 1 – Allocate and preview Space parents

Task `CLO-1161`. Implement allocation in the daemon's worker store, use it for automatic placement, and expose the same default in the device-side Git clone preview.

- [x] Verify two Spaces can both place `infra`, occupied names get a separate parent, and existing bindings stay at their saved paths

Commit `3114a48bc` received independent review. The worker and Git clone suites passed 107 tests. The workspace protocol suite passed 294 tests. The daemon typecheck passed. The scoped preview regression also passed with an empty registered checkout.

## Stage 2 – Preview and clone new Git repositories

Task `CLO-1162`. Depends on stage 1. Forward Space identity from the shared editor through the clone form. The clone job uses the previewed absolute path.

- [x] Verify the scoped clone preview, explicit overrides, and compatibility with older endpoints

The four app suites passed 66 tests and the app typecheck passed. The fixture renderer showed the complete clone path at 390 px and 1150 px viewport widths.

## Integrated verification and delivery

Focused worker, clone, workspace protocol, transport and editor checks passed. Biome passed for the changed sources and tests. Verification used temporary daemon data and the fixture renderer. The user's Docker device was outside verification.
