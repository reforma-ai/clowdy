# Shared chat images (CLO-1133)

See [research](research/index.md). The chosen behavior is to keep an explicit copy of each image the agent shares. The conversation shows a clickable preview, and Info lists the same image in Outputs. Ordinary file links still refer to their files.

- [x] CLO-1134: Add the image-sharing command and persist images through the existing run image storage (`3d2a3b462`). The real CLI can share a temporary file, and the run image and Outputs stay available after the file is deleted.
- [x] CLO-1135: Show the image preview in the chat and open it in Lightbox. Delivered with this plan on `clowdy/dev`.

The focused suites passed 24 daemon tests and 34 app tests. An isolated daemon and Electron renderer opened the saved image from the chat and from Outputs after the source file was deleted. The preview and answer aligned at 1150 px and 360 px. The viewer fit the narrow screen and the preview uses the shared 4 px focus ring. The candidate OTA bundle built successfully. Packaged Windows and a remote daemon were outside the check.
