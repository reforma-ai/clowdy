# Open original screenshots from chat (CLO-1133)

See [research](research/index.md). The user chose to open the original screenshot. Chat and Info → Outputs keep the preview and viewer while the file exists. Existing shares keep their stored images. New shares retain a verified reference, and cleaning up the original makes the preview unavailable on the next read.

## Stage 1: Register and serve the original (CLO-1134)

- [x] The agent CLI reads the image under shell permissions and sends its canonical path and content digest. The executing daemon verifies the file inside the run's working folder or a system temporary folder.
- [x] A private reference follows the stream item through deletion and forks. The existing authorized image endpoint verifies the file identity and its digest. It returns 404 if the original is missing or has changed.
- [x] Focused daemon checks cover the CLI, Outputs, retrieval before and after deletion, rejection of a different file at the same path, and stored images.

Delivered in `45ef99ce2`. On macOS, 42 focused daemon tests passed, plus two archive and schema checks. An isolated v82 database backed up and migrated successfully. A previously stored screenshot reopened byte-for-byte.

## Stage 2: Reopen the source from the viewer (CLO-1135)

Depends on CLO-1134. Keep the current named, keyboard-accessible previews. The chat and Outputs check the original when opening it, including if a thumbnail has already loaded.

- [x] Verify the renderer against an isolated daemon and check the missing-source state without restarting the running app.
- [x] Review the integrated change and deliver on the chat branch.

Electron opened the original from chat and Outputs at 1150 px and 360 px. The viewer side insets were equal at both widths. Both surfaces showed their existing error state after the original was deleted in the same session, with the thumbnails already loaded. An independent reviewer checked file scope, identity and viewer freshness. The focused app suites passed 40 tests. App and daemon type checks, targeted lint, and the isolated OTA candidate build passed. The branch is `clowdy/dev`. Windows and a remote daemon were outside the check.
