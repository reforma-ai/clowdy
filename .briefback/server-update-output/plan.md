# Server update output

Feature: CLO-1264

Update server opens a Clowdy dialog for managed SSH and Cloud devices. It shows installer output, a readable reason when the update is refused, and the final result after the daemon reconnects. The update uses the existing signed release flow. It still waits for active runs to finish.

- [x] CLO-1265. Persist the updater's output on the device and include a bounded tail in the existing status response. Verify active-run refusal and output retention.
- [x] CLO-1266. Open the output dialog from the shared menu and reconcile the operation after reconnect. Verify successful, busy, and failed results, including older daemons that return a status without output. Inspect the rendered dialog.


## Verification

- The shell tests cover a busy managed daemon before download and a verified update. A temporary server directory also confirmed the status-only response reads the latest 8 KiB of installer output without fetching releases.
- Desktop type checking, owner-only protocol checks, and focused tests cover the update dialog, duplicate clicks, legacy status, reconnect, and Cloud sidebar entry.
- The fixture renderer was inspected at 1200 px and 390 px with busy, running, and successful operations. The dialog preserved its alignment and wrapped the log on narrow screens.
- No live server was updated.
