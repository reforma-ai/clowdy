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

Known limits: an event that arrives while the app is open and is still unread 30 seconds later, with the app then in the background, is told twice. Opening a chat does not count as answering its question, so a question is pushed until it is answered.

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
