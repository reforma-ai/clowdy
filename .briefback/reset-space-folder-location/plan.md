# Reset a Space folder location

Feature task `CLO-1166`. [Research](research/index.md).

Use default selects the standard location on the selected device for an attached Git folder. Reset keeps the original checkout, the native folder ID, and the shared repository address. Reuse a compatible unclaimed checkout at the standard location or prepare an empty place for the existing Clone action. Autodiscovery continues for other folders.

## Stage 1 – Pin the default on the device

Task `CLO-1168`. Use the same Space directory and placement rules for default paths. Expose a worker operation through the existing scoped folder policy. Reject stale bindings and keep the source intact. Verify the result after discovery, collisions, and repeat requests.

- [x] Worker and workspace protocol verification

Commit `780fede43` passed 77 worker tests, 295 workspace protocol tests, a focused request through a real enrolled daemon tunnel, and the daemon typecheck. Review findings about clone locks and exact destination handling were fixed.

## Stage 2 – Use default in Edit folder

Task `CLO-1169`. Depends on stage 1. Stage the reset in the Location field and send it on Save to the selected device. Preserve Browse and the active-agent guard. Check cancellation, device support, and the rendered form.

- [x] App tests and visual verification

Four app suites passed 81 tests, including a reset staged in the editor and applied on the enrolled device. App typecheck and Biome passed. The fixture renderer confirmed aligned fields and control spacing at 390 px and 1150 px, with Use default staged or disabled while agents work.

## Delivery

Commit verified stages to the chat branch. Run focused checks across the worker, protocol, and app.
