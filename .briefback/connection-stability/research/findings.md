# Why the phone still says "Reconnecting to the MacBook"

The phone uses the web app over mobile data; the MacBook is at home on Wi-Fi and runs the dev app. Measured on 2026-12-29, live data read only.
Earlier work: `../../device-reconnect/` (large histories), [renderer load research](https://github.com/reforma-ai/clowdy/tree/fc03143dc71fe79c340ac93d1f6fe9e43432e03d/.briefback/reconnect-lag).

## Causes

1. **Every push to `next` restarts Clowdy Cloud** (`.github/workflows/deploy-alpha-backend.yml`), 71 times on 2026-12-28 and 28 on this day. The
   restart takes about 0.7 s and drops every phone and device. 57 of the 91 deploying merges since 2026-12-28 touched neither the backend, the
   daemon nor the protocol.
2. **The dev daemon on the MacBook restarts when its sources change** (`apps/desktop/src/main/daemonKeeper.ts`): 11 to 17 times a day.
3. **Recovery added seconds to each of them.** The phone asked, was refused because the device was not back yet, and doubled its wait. A 0.7 s
   cloud restart kept it away for 3.0 s, exactly the delay of the toast, so the toast came and went by chance.
4. **"Connecting" and "Syncing" had no delay**, so opening a Space flashed the toast for as long as its first read took.

Live check: the cloud restarted at 23:08:04Z, both sockets of the MacBook closed at 23:08:04 and were open again at 23:08:05. In the 16
minutes watched (23:02 to 23:18) they did not close at any other time.

## Refuted

- The mobile network or the Wi-Fi: no drop without a restart was seen on the MacBook's side. The phone's own link was not measured.
- Expiring web tokens: they live as long as the session, 7 days.
- The installed release app competing for the same device: it is another machine, already removed, and is refused.

## Decisions (the user's)

- Every push keeps restarting the cloud; a swap of the web pages without a restart was offered and declined.
- The toast says "Reconnecting" after 8 s. "Connecting" and "Syncing" wait too, so that switching Spaces does not flicker.

## Result (`tools/restarts.tsx`: real backend, daemon and client; 120 ms to the phone, 130 ms to the device, TLS modelled)

| Outage | Out of reach before | After |
| --- | --- | --- |
| Cloud down 0.7 s | 3.0 s | 2.3 s |
| Cloud down 1.5 s | 3.0 s | 3.2 s |
| Cloud down 3 s | 5.7 s | 4.1 s |
| Device daemon down 1.5 s | 2.7 s | 2.4 s |
| Device daemon down 3 s | 5.2 s | 3.9 s |
| Device daemon down 5.5 s | 9.7 s | 6.4 s |

All of the "after" values are below the 8 s of the toast. How long the real daemon on the MacBook is away during a restart was not captured.
