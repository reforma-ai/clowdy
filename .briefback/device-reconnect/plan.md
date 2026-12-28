# Keep the phone connected to a device with a long history

Feature: CLO-1095. Research: `research/findings.md`. Older apps, devices and backends keep working with every stage in any combination.

- [x] CLO-1096, `d1a6a549c`. **Deliver every missed event to a slow client.** `apps/daemon/src/http/interactive-session.ts`.
- [x] CLO-1097, `35fe131c5`. **Leave the texts of other chats out of a long catch-up.** A subscription asks for it when the device offers it (`ready`). Past 100 missed
      items the device skips them and says so in `subscribed`, and the app reads the streams it holds again (`history=changes`). Short gaps replay in
      full, as before. Needs 1.
- [x] CLO-1098, `136865003`. **A light Space snapshot.** `omitResults=1` leaves `Run.result` out and marks sub-agent runs with `hasResult`. The card asks for its parent's
      `child-results`. Tunnel snapshots go over HTTP, where the backend compresses JSON.
- [x] CLO-1099, `943ef0968`. **Go on from the cursor after a long outage.** The recovery follows again from the cursor. A full reload stays for a session that did not load.

Check: focused tests per stage, then `tools/repro.tsx` before and after, then an independent review.
