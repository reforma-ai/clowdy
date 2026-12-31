# Stabilize shared chat image previews

Feature task: CLO-1267
Research: [Shared image preview loading](research/README.md)

## Stage 1: Publish screenshot dimensions

Task: CLO-1268
Commit: 31c692a13

- [x] Include validated raster dimensions in new screenshot stream references. Old records remain readable.
- [x] Verify dimensions and original-file revalidation with share-image integration tests.

## Stage 2: Draw and reuse previews

Task: CLO-1269
Depends on: CLO-1268

- [x] Use the attachment shimmer at the final tile size wherever dimensions are known. Start older images with an estimated square and remember the decoded dimensions.
- [x] Retain recent validated preview blobs in bounded renderer memory, scoped to their transport. Keep the existing original-file check when opening a shared screenshot.
- [x] Verify first load, chat remount, retry, lightbox and portrait and landscape row geometry. Review the integrated change.

## Verification

- The daemon image integration suite passed all 18 tests. The four affected renderer suites passed 136 tests, and the Lightbox suite passed 31 tests. The app and components package type checks and scoped Biome passed.
- Electron fixtures at 1150 px in light mode and 360 px in dark mode showed the same tile dimensions before and after pixel load. The tile gap was 8 px in both cases. Returning from a different chat made zero additional preview requests.
- Review found rotated JPEG dimensions, the need for a renderer-wide cache limit, and gallery navigation that could bypass checking cached originals. JPEG orientation now feeds the published size. Cache entries share a renderer-wide limit of 32 entries and 32 MiB. Opening a gallery validates only the active screenshot, which keeps an unavailable sibling from delaying the selected image.
