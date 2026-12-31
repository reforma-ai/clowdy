# Push notifications on mobile

Feature task `CLO-1154`. Coordinated from the chat on `kachurun/research-generated-chat-ui`.

Local notifications (`.briefback/mobile-system-notifications/plan.md`) work only while the phone keeps the app running. Clowdy Cloud should send the notification through Google or Apple when the app is suspended or closed.

## Decisions

- A push shows the chat title and what happened. The backend passes the title on and never stores or logs it. A machine sends it only while its owner has a registered phone.
- About 30 seconds after the event the machine checks again. It drops the push when the chat was read on any device, no longer waits for an answer, was archived or deleted, or works again.
- Build Android and iOS. Android goes live first, because TestFlight signing is not configured.
- Clowdy Cloud only. A self-hosted backend has no push keys and answers `active: false`, and its phones keep local notifications. A relay is out of scope.
- The user creates the Firebase project.

## Contract

`packages/protocol/src/backend.ts`: `BackendPushRegistration`, `BackendPushEvent`, `BackendPushData`, the `push` capability, the `push-state` and `push` worker messages, and `PUT`/`DELETE /v1/session/push`.

1. The phone registers with its session credential. The row belongs to the credential ID, and a push token belongs to one row, so signing in to another account moves it.
2. The backend sends `push-state` to capable workers of that user after `welcome` and when the answer changes.
3. The machine evaluates new transitions as `packages/app/src/features/notifications/notifyActivity.ts` does, waits, checks again and sends `push`.
4. The backend filters by each phone's preferences, writes the localized body and delivers. The chat ID collapses pushes of one chat.
5. The phone shows nothing for a push while the app is open. In the background it leaves the notification to the push when registration for that backend is active.

An older worker closes its connection on an unknown message, so `push-state` goes only to a worker that advertised `push`. An older backend ignores `push` and answers 404 to the routes, which the phone reads as inactive.

Known limits: an event that arrives while the app is open and is still unread 30 seconds later, with the app then in the background, is told twice. A current daemon advertising questionReads suppresses or removes a question notification once its request was seen in a focused, visible chat. The chat still waits for an answer. Older apps and daemons keep their earlier behavior until they support the mark.

## Server keys

| Variable | Value |
| --- | --- |
| `CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT` | Path to the Firebase service account JSON, readable only by the backend |
| `CLOWDY_BACKEND_APNS_KEY` | Path to the APNs `.p8` key |
| `CLOWDY_BACKEND_APNS_KEY_ID`, `CLOWDY_BACKEND_APNS_TEAM_ID` | IDs of the key and the team |

Each platform is on only when all its values are set. A partial APNs set or an unreadable file stops startup with a clear message.

## Stages

- [x] `CLO-1227` Server and machine. Owns `apps/daemon/**`. Depends on the contract (`e44c4b351`). Commits: `27ae0d65b` machine side, `7b2dd6dd6` server and delivery, `0a2b08b8a` and `fb32945ad` review fixes.
- [x] `CLO-1228` Phone apps. Owns `apps/mobile/**`, `packages/app/src/platform/mobileHooks.ts`, `packages/app/src/features/notifications/**`, `packages/app/src/features/settings/NotificationsPage*`, and `.github/workflows/release-mobile.yml` when needed. Depends on the contract. Commits: `72aa72d2a` registration and taps, `5f35dc07b` native setup, `f24bdadf7` release workflow, `03c56fd6c` and `643c0db57` review fixes.
- [x] `CLO-1229` Firebase setup and a check on a real Android phone. Depends on both stages and on the user's Firebase project.

Both stages passed an independent review after fixes.

The integrated gate on the branch merged with `next` failed: 32 of 34 tasks passed, and no push test failed. The daemon failures passed when run alone or without the agent session's own environment. Four app failures were phone layout tests from `fd24eb92f` that did not follow the measured width, fixed in `6bd9cd6e0`. The GitHub settings failure was fixed in `039cc23ba`. The full gate was not run again.

#140 brought the feature to `main` as `e13e02976`. The combined code passed the build, lint, types and all tests outside the daemon. Five daemon tests failed: three browser tests fail the same way on the old `main`, one is as flaky there, and one passed when run alone.

Clowdy Cloud has the Firebase key since 2026-12-31 and restarted healthy with it. Android 0.1.337 is the first build with push. The user confirmed on 2026-12-31 that push works on their Android phone, so the `clowdy-push` account may send. The iPhone waits for signing and the APNs key (`CLO-1194`), and its release follows `apps/mobile/RELEASING.md`.

Another chat edits `packages/app` in the same checkout. Commit by path and leave its files alone.

## Sources

- [FCM HTTP v1 messages](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages): `token` is deprecated in favor of `fid`, still works and also takes a `fid`. The [migration guide](https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids) names no removal date.
- [Sending requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), [token-based APNs connections](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
- [Capacitor push notifications](https://github.com/ionic-team/capacitor-plugins/blob/main/push-notifications/README.md)

## Android status and removal (CLO-1248, CLO-1256)

Settled on 2026-12-31: Android shows the Space name, chat title, short localized status
and round colored status icon. No chat content leaves the computer. Android 0.1.337
and iPhone retain text notifications. iPhone receives no silent removal messages.

- [x] `CLO-1250`: Compatible payloads and schema 49 flag, `ab45fe6f1`
- [x] `CLO-1249`: Native appearance, `630b1e9a4`, locales `8ff75f21d`
- [x] `CLO-1256`: Question reads `33f83ba2b`, server removal `67f8df1d0`, native `da4ed55d1`
- [x] `CLO-1251`: Independent review, focused checks and final Android builds

The one registration flag is `drawsStatus?: true`. Android retries without it against
an older strict backend. `BackendPushEvent.spaceName?: string` is cleaned/cut like
the title and never retained or logged. The server assigns durable revisions per machine with
`max(previous + 1, Date.now())`, stored in `push_sync_state`. Workers carry no
revision, so restoring their database cannot suppress new pushes. FCM show data is `operation=show`, `revision`,
`title`, `body`, `kind`, `space`, `sound` and routing IDs, all strings. Capable
Android receives server ordering even for shows from an older worker, which still
cannot request removals.

Schema stays 49, adding routing-only `push_deliveries` and `push_sync_state`.
Per-machine preparation queues precede provider awaits, token rotation preserves
recipient history and the server ordering counter survive restart. Removal wins ties.
New `push-remove` and chunked-complete `push-sync` envelopes are ignored silently
by old servers. Startup seeds possibly-pushed unread chats and reconciles only
recorded recipients. Read-before-timer sends neither show nor needless removal.

Removal data is `operation=remove`, JSON `chatIds`, `revision`, `machineId`, packed
to 3500 data bytes and max 100 IDs. NORMAL priority and 28-day TTL are independent of
the 30/min real-push budget. Shows keep HIGH priority and 1-hour TTL. Server ordering preserves delayed delivery and replacement generations.

Optional `Run.attentionSeq` is the newest activated question/approval stream seq
while waiting. Keeping the newest closed request avoids generation rollback when
concurrent cards end. Preparing requests are excluded until visible. `questionReadId`
is `run.id:attentionSeq`, under `question:<chatId>`. `questionReads` gates isolated
read writes so old daemons never receive unsupported keys. A focused, actually shown
chat marks the request seen, suppressing its timer or removing its notification even
unanswered. Attention state, badges, lists and in-app sounds stay unchanged. New
requests get new generations and remote pushes. Existing local alert behavior for
a second question without a status change stays unchanged.

Android local delivery shares the native renderer/PNGs because Capacitor supports
subtext only on group summaries and loads large icons as bitmaps. Existing tap paths
are preserved. Local notifications share chat tags and clear on open/read. History
is bounded to 2048 records per machine, 32 machines and 24 hours. Overflow and expiry forget uncertain history and favor showing pushes. There
is no retired cursor floor. Local reads diff cached prior marks, and opening a
visible chat clears its displayed notification unconditionally, even offline. Active-notification metadata also protects newer shows after history expiry.
`onDeletedMessages` preserves unread notifications and forces reconciliation on the
next app resume. It cannot reconcile while JavaScript is stopped.

The original build evidence below is superseded by the post-review gate on `b6493818c`. Native evidence,
commands, source/APK hashes and limitations are attached to `CLO-1256` and saved in
`/tmp/clowdy-status-build-vm89iveq/android-cancellation-checks.md`. Icons were inspected
at 48/200 px on light/dark: `/tmp/clowdy-status-icons-tools/status-icons-review.png`.
The SQLite query probe used the existing run/seq index: 100 non-waiting runs added
zero stream queries, and 1000 lookups over a 50k-item stream took 1.81 ms with the
latest request near its end. No extra local schema step or stream query is needed
for non-waiting run lists. The full repository suite was not run. Server deployment,
signed publication and the user's phone check remain with the parent. Work stays on
the current branch without merging. The user's setup.md was left untouched.

### Accepted review corrections

The server now owns the durable ordering clock: max(previous + 1, Date.now()) per
machine, persisted in push_sync_state. Worker messages carry no revision. This
replaces the original source-cursor design and its reset/overflow suppression.
Local events never compare source cursors with server revisions. Uncertain history
must favor showing pushes, with no conservative retired floor. Forced registration
refresh targets only that user's active computers. Read cleanup diffs new marks,
and a visible chat clears its shown notification unconditionally, even offline.
All four accepted defects were reproduced by failing regressions before their fixes.
Source review passed and code was committed as `b6493818c`. Complete requested
files and release checks run after the final code commit, superseding earlier gates.

Post-review checks on b6493818c: the complete backend-push, provider, worker-push-events,
upgrade and PostgreSQL-import files passed 156 tests with temporary PostgreSQL and no
skips. Full protocol rerun passed 643 tests after an unrelated concurrent timeout.
Daemon/protocol/app/mobile lint and types passed. Mobile 25, notification 48 and
native JVM 13 tests passed, as did the rebuilt mobile bundle. Final APK verification
is recorded separately in android-review-fixes-checks.md. No code changed after this
code commit. The simpler ordering no longer uses source cursors or snapshot
watermarks, and native uncertainty favors an extra notification over losing a push.
Remote removals leave an unversioned local notification alone when its order is
unknown. Local read/open still clears it. Production deployment and phone tests remain.
