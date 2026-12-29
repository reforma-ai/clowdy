# Context icons for operation toasts

**Feature task** `CLO-1075`

The shared Toast region already put a type icon or a connection spinner in its leading tile. Progress notifications omitted that tile. In the supplied example, one merge is active and another is waiting, and both rely on text to identify the operation.

Use the existing leading tile on every toast. Operation progress uses its own neutral icon in the tile and keeps the bar. Plain messages use a neutral information icon. Results use their existing status colors and symbols. A status with a spinner keeps one leading tile. The merge icon identifies both active and queued merge jobs.

## Shared toast presentation

**Stage task** `CLO-1076`

- [x] Support `toast.progress({ icon })` where `icon` is a design-system SVG component. Use a neutral clock when a caller has no operation icon.
- [x] Use the same tile for plain, progress, result, and running-status toasts. Preserve progress semantics, keyboard actions, and dismissal.
- [x] Verify the tile, progress state, and spinner behavior in `packages/components/src/Toast/Toast.test.tsx`.

Implemented in `42dcb8ba1` in `packages/components/src/Toast/Toast.tsx` and `Toast.module.css`. The icon is decorative and the text and progress semantics convey the operation. All 14 Toast tests passed after the final shared change. The component and application typechecks passed.

## Operation icons

**Stage task** `CLO-1077`  
**Depends on** the progress icon option from `CLO-1076`.

- [x] Assign contextual icons to all 18 app progress call sites. Merge uses `Merge`. Rebase uses `MergeBase`, matching the existing Git tool card.
- [x] Verify the rendered active and queued merge toasts, an operation with a measured value, a result toast, and a device-status toast. Check a narrow window and both themes.
- [x] Verify affected packages for delivery through the current chat branch.

The app uses the shared Toast region in both desktop and web. Both merge toasts display the merge glyph and a progress bar when one merge waits behind another. These states were checked in a 1080 px light Electron fixture through the actual Git action. A 390 px dark renderer capture showed counted progress, success, and a device reconnection spinner, and the toast content stayed inside the viewport.

The merge and device-status suites passed 200 tests. Six suites for other updated operation callers passed 171 tests. Independent review, scoped Biome, and whitespace checks passed. The live checks used fixture data.
