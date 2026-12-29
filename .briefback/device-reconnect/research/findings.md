# Why the phone keeps reconnecting to the MacBook

The phone (web app over Clowdy Cloud) shows the MacBook as reconnecting all the time. Docker devices on the same MacBook do not. All of them share
the code and the network, and differ in size: 1901 chats and a 2.9 GB database against under 1 MB. Measured on 2026-12-28, live data read only.

## Causes

1. **A slow client silently loses events (a bug).** `InteractiveSession.follow` moved the subscription to the end of a batch of 200 before sending
   it. When the send buffer passed 512 KB it stopped mid-batch, and the rest of the batch counted as sent. In a test 259 of 1500 missed events
   arrived. Since `efd787a39` (2026-12-11). A small device never has 512 KB to catch up on.
2. **The catch-up carries every chat's text.** 8 hours of the MacBook's log are 40 MB, 37 MB of them `stream.item` of all chats. The app drops the
   ones of chats it has not opened (`StreamStore.applyItem`), after downloading them on the socket the open chat uses.
3. **A Space snapshot grows with the history.** The largest is 8.4 MB, 6.1 MB of it `Run.result`, which only a finished sub-agent's card in an open
   chat reads. It travels uncompressed. Any full reload shows "reconnecting" for as long as the download takes.
4. **30 seconds without network end in a full reload.** `#recoverSessionFeed` started `#reloadSession` although the cursor was still good.

## Reproduction (`tools/repro.tsx`, real backend, daemon and stores, synthetic data)

| Scenario, MacBook-sized device | Before | After |
| --- | --- | --- |
| Full reload, 5 Mbit/s | 15.1 s, 8.7 MB | 0.6 s, 0.1 MB |
| Full reload, 1.2 Mbit/s | 59.7 s, 8.7 MB | 1.2 s, 0.1 MB |
| No network for 40 s, 20 Mbit/s | 8.7 MB again | 0.1 MB |
| Asleep, 10 MB missed, 5 Mbit/s | the last change never arrives | current after 1.8 s |
| Asleep, 40 MB missed, 5 Mbit/s | the last change never arrives (at 20 Mbit/s) | current after 1.8 s |

A small device needed 0.6 s for a full reload before the change. Synthetic chats repeat themselves and compress better than real ones: the real
snapshots below are the honest sizes.

Real snapshots of all Spaces: 11.47 MB; gzip 3.44; without results 3.99; without results and gzip 0.75.

## Refuted

- The daemon builds snapshots in 1 to 43 ms: its CPU is not the cause.
- Live events average 2 KB/s: they do not fill the link.
- A reload restarting every 60 s forever: it did not happen even at 0.8 Mbit/s.
- On a 1 Mbit/s link a subscription was confirmed after 8.2 s behind a 1.85 MB answer, and the app drops the socket at 10 s. A slower link would
  cross that. Not observed, and the smaller answers remove the reason.
