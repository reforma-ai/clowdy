# Local chat CLI

CLO-1335. Working checkout: `/root/Clowdy/workspaces/clowdy/0R9ACY08/clowdy`.

The first release starts a new chat and returns its events and result from a local shell. The same command works against the device daemon whether the GUI is open or closed. The desktop distribution work in this slice is documenting the existing per-user launcher and designing installation and cold start.

- [x] CLO-1337 (`1da69f617`). Expose Space discovery and a one-shot chat command through the existing CLI bundle. Use the same local authentication as Desktop. Cover a completed root run, scoped events, failure and timeout, and the existing agent CLI boundary.
- [x] CLO-1336. Document invocation on Linux, macOS and Windows and the desktop installation design. Verify the generated Linux launcher and identify desktop behaviors that need native verification.

[Current behavior and distribution design](research/current-behavior.md)

The bundled Linux entry points passed the standalone daemon smoke with an ACP fixture. The generated launcher accepted a prompt on stdin and returned the stored reply as JSON. Focused tests checked JSON Lines events, agent-session refusal and a run finishing after the terminal timed out. Desktop launcher paths were verified in the source. Packaged macOS and Windows startup were outside the test environment.
