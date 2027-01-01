# Local chat CLI

CLO-1335. Working checkout: `/root/Clowdy/workspaces/clowdy/0R9ACY08/clowdy`.

The first release starts a new chat and returns its events and result from a local shell. The same command works against the device daemon whether the GUI is open or closed. The desktop distribution work in this slice is documenting the existing per-user launcher and designing installation and cold start.

- [x] CLO-1337 (`1da69f617`). Expose Space discovery and a one-shot chat command through the existing CLI bundle. Use the same local authentication as Desktop. Cover a completed root run, scoped events, failure and timeout, and the existing agent CLI boundary.
- [x] CLO-1336. Document invocation on Linux, macOS and Windows and the desktop installation design. Verify the generated Linux launcher and identify desktop behaviors that need native verification.

[Current behavior and distribution design](research/current-behavior.md)

The bundled Linux entry points passed the standalone daemon smoke with an ACP fixture. The generated launcher accepted a prompt on stdin and returned the stored reply as JSON. Focused tests checked JSON Lines events, agent-session refusal and a run finishing after the terminal timed out. Desktop launcher paths were verified in the source. Packaged macOS and Windows startup were outside the test environment.

## Desktop installation

- [x] CLO-1339 (`4500f7ccd`). On an unavailable daemon, the installed launcher requests a headless Desktop start using the cached verified bundle, then retries the same loopback handshake. The Linux CLI harness exercised the cold-start request, startup refusal, argument isolation and a warm daemon.
- [x] CLO-1338 (`4500f7ccd`). Add Install CLI in Settings → About. Install a dedicated per-user launcher and expose its directory to new terminals. Focused tests exercised repeat installs, argument forwarding with spaces, and the Settings action. The visible fixture was checked at 1100×790 and 660×720.

The button is an opt-in action on packaged macOS and Windows. It exposes the local terminal command in new terminals. Desktop's single-instance lock coordinates simultaneous launches. The CLI keeps its own standard input, output and exit codes while Desktop starts without opening a window. Linux keeps using the service it already ships.

Native verification remains open. Use installed macOS and Windows builds to check PATH updates, non-ASCII installation paths, opening Desktop during a cold start, and concurrent CLI calls immediately after reboot.

## Scripted chat lifecycle

The local CLI already persists chats and prints their IDs, but a script loses access to the result when its waiting process exits. Project snapshots contain chat and run state at a matching event cursor. A chat reuses its orchestrator run ID across turns, so a follow-up must start from the event position of the new message. The existing agent-session CLI already has its own credential and command boundary.

- [x] CLO-1361. Add `run --detach`, `status`, and `wait`. Use a Space ID and root chat ID to inspect the latest turn and collect its result from a separate process. Use the stored result if the turn finished before the waiter connected. Verified active and completed turns, timeouts, wrong-Space rejection, and the existing agent-session boundary.
- [x] CLO-1362. Add `send` for a follow-up after a root chat's run finishes. Refuse an active run or pending queue before enqueueing. Correlate the wait with the new turn on the reused run and save its reply before another turn can change the history. Verified consecutive turns, refusal during an active run, and a detached follow-up collected by another process.

Use the existing local daemon connection and keep the current `run` output and wait behavior. The first package covers lifecycle commands for root chats on the same device. The packaged launcher needs no changes.
