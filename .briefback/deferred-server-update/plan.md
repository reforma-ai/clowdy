# Deferred server updates

Feature: CLO-1273

The managed Linux server prepares the requested release in the background and activates it in the first safe idle window. A pending update does not block new chats. Once the daemon reserves an idle restart, the existing admission protection covers the switch. Closing the dialog or reconnecting a client has no effect on the request.

## Previous behavior

The desktop development daemon keeper retries a stale restart every few seconds and waits for active runs and Git writes. The server's automatic timer previously skipped the release check on a busy device and tries again about an hour later. Its explicit update command previously exited before downloading if there are active runs. Both server paths already use a signed release, pre-upgrade backup, restart reservation, health check, and rollback.

## Stages

- [x] CLO-1275. Separate preparation from activation in the managed server updater. Keep sufficient state to resume after an updater or daemon restart. Wait outside the installation lock. Recheck the installed version, release channel, and automatic-update setting where applicable before reserving an idle restart. Reuse signing, backup, and health checks. Test repeated attempts, cancellation by changed automatic-update policy, reconnect, and concurrent work admission.
- [x] CLO-1274. Show the existing operation and its wait state in the dialog. Keep the result accessible after a normal reconnect, and verify the compact layout, details, and legacy statuses.

## Status contract

Keep the existing operation status values. Add an optional phase of `preparing`, `waiting-for-idle`, or `activating` during `running`. Old clients still see an in-progress update. Old servers continue to work without a phase. Use the existing owner-only status route for progress.

## Verification

Use throwaway managed-server fixtures for busy-to-idle, policy changes, and recovery. Exercise both systemd and the detached runtime as far as the environment supports, and independently review the activation and rollback boundaries. Verify the window at desktop and narrow widths. Leave live devices untouched.


The server fixtures covered preparation while busy, automatic activation after idle, recovery, policy changes, signature checks, Git and run admission, and rollback. The app fixtures covered the waiting state and reconnection. The rendered dialog was inspected at 1200 px and 390 px. Actual systemd execution and live installs were outside this verification.
