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

## Review

An independent review of the four stages found four defects, all in the app and all fixed in the commit that adds this section:

- A reload asked Cloud for every loaded Space at once and could pass the 16 requests an account may have open on a device. Three snapshots are read at a time.
- A snapshot over HTTP on a dead connection held back every later reload. It is given up after 30 s without a byte.
- After a refused connection (403, a policy close) the feed was followed from its cursor for ever. Such a feed gets a reload again, which opens the device anew.
- A sub-agent's report stayed missing when the connection was lost under its read. The cards on the screen ask again.
