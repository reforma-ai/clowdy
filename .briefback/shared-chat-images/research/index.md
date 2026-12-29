# Shared chat images (CLO-1133)

`FileChip` opens Files only for paths in the chat's tree. A path such as `/tmp/screenshot.png` goes to the outside-file action menu. `chat output-add` accepts files in a Space folder, so it cannot make a temporary path durable. The computer CLI saves screenshots temporarily and already has a cleanup command.

Browser tool captures and generated images already use `tool_images`, an authenticated image route, and the chat's Lightbox. Generated images are also indexed as chat image outputs. Reusing that flow gives the published copy the same lifecycle as the chat and avoids adding a disk browsing API or changing the project tree.

The image-sharing CLI reads the source under the shell's permissions, then uploads only the bytes and filename to the authenticated run. This also works when the shell and the daemon have different temporary directories.

Verify by sharing a PNG through the chat tool, removing the temporary file, and reading the image through the run's image route and Outputs. Render a finished conversation with a shared image, open its preview, and inspect desktop and narrow widths.

## Original file follow-up

The user chose to open the source, including for new shares from a temporary folder. Stored images stay readable. Each new share needs a private file reference on the daemon that runs the agent. The CLI resolves relative paths and hashes the bytes it reads. The daemon verifies that digest under the run's working folder or a system temporary folder and records the identity of the opened file. The authorized tool image route already serves chat previews and Outputs on the caller's device transport. It has a no-store response, but the renderer retains thumbnail object URLs. Opening a file-backed preview needs a fresh read independent of its thumbnail.
