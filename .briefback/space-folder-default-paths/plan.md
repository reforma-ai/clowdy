# Group new default folders by Space

Feature task `CLO-1160`. [Research](research/index.md).

New defaults use a readable parent named for the Space under the selected device's configured projects directory. The device saves the parent by backend and Space ID so same-name Spaces use separate parents and renames retain the assigned parent. Existing bindings, discovered checkouts and explicit destinations retain their existing behavior.

## Stage 1 – Allocate and preview Space parents

Task `CLO-1161`. Implement allocation in the daemon's worker store, use it for automatic placement, and expose the same default in the device-side Git clone preview.

- [x] Verify two Spaces can both place `infra`, occupied names get a separate parent, and existing bindings stay at their saved paths

The worker and Git clone suites passed 107 tests. The workspace protocol suite passed 294 tests. The daemon typecheck passed. The scoped preview regression also passed with an empty registered checkout.

## Stage 2 – Preview and clone new Git repositories

Task `CLO-1162`. Depends on stage 1. Forward Space identity from the shared editor through the clone form. The clone job uses the previewed absolute path.

- [ ] Verify the scoped clone preview, explicit overrides, and compatibility with older endpoints

## Integrated verification and delivery

Use the focused worker, clone, transport and editor tests. Commit verified work in this checkout.
