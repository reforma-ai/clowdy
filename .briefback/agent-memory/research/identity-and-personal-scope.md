# User identity and where personal memory can live

## What identity exists

- A backend account is `users` (`BackendUser { id, name, email?, avatar? }`, `packages/protocol/src/backend.ts`). Credentials are `BackendPrincipal`: `client` (a member, with `userId`), `worker` (a machine, with `machineId`), `admin`. A machine is owned by one user (`BackendMachine.ownerUserId`) and acts for them.
- Accounts are per backend. Cloud accounts come from invitation registration, optional public registration (verified email) and Google/GitHub sign-in (README, "People and invitations"; `apps/daemon/src/backend/social.ts`, `publicAccounts.ts`). The local backend creates one default user and a personal team at first start (`local-credentials.json`). Nothing links the local user to the Cloud user: they are different ids on different backends. The same email on two backends is not a join key anywhere in the code I read.
- A user can belong to several Organizations (stored as `teams`) on one backend. `personal_organizations (userId, teamId)` marks the user's Personal organization, and `personal_spaces (userId, spaceId)` marks the one canonical Personal Space (`apps/daemon/src/backend/store.ts`, create-space code near lines 841 to 907). The Personal Space is how "my stuff" already follows a user across machines on one backend; the CHANGELOG entry "Unified Personal Space sync across devices with backend task merging" says so.
- Desktop signs in with a browser consent flow (`BackendSignInInput`, `apps/desktop/src/main/backends/signIn.ts`), then keeps the member credential encrypted by the system keychain (`secrets.ts`). Sign out revokes it and keeps the connection listed as `signedOut`.

## Per-user cloud data that already syncs

Only one mechanism exists: scoped settings.

- Table `scoped_settings (scope, subjectId, value, revision)` with scope `user`, `team` or `space` (`apps/daemon/src/backend/settings.ts` `BackendSettingsService`; routes `GET/PUT /v1/settings/user`, `/v1/teams/:team/settings`, `/v1/spaces/:space/settings`, `/v1/spaces/:space/settings/resolved`; types in `packages/protocol/src/backendSettings.ts`).
- The value is a closed zod schema (`backendSettingsSchema`, `.strict()`): `branchPrefix`, `pullRequestAttribution`, `delegation`, `archiveRetention`. Unknown keys are rejected. A new key is a protocol change plus a default in `resolved()` plus a source entry.
- `PUT` replaces the whole document with a `revision` compare-and-set (409 `conflict` on a stale revision). Precedence in `resolved()`: defaults, then user, then space, then team (team wins).
- User scope accepts only a `client` principal (`if (actor.kind !== 'client') throw forbidden`). A worker gets user preferences only through `resolved`, where `userId = machine.ownerUserId`. Writing user scope from a daemon would need a new route that resolves the owner like `resolved` does.
- Caveat: I found no desktop code that calls `PUT /v1/settings/*`. The only references in `packages/app` are test fixtures (`fixtureBackends.ts`); the writer is the browser admin (`authHttp.ts` also instantiates `BackendSettingsService`). The README says "Device UI" settings (theme, layout) stay on the device, and provider, filesystem and credential settings stay worker-local. So user-level settings sync exists in the backend but is barely used by the app today.
- The branch prefix in the settings window is a device preference: `packages/app/src/features/chats/branchPrefix.ts` keeps it in browser storage and sends it to the daemon (`PrefixDelivery`). Daemon-wide switches (workflows, native sub-agents) live in the daemon's `app_settings` (`apps/daemon/src/db/appSettings.ts`, for example `readClowdyWorkflowsEnabled`) and belong to one machine, not the user.

## Chat owner on shared machines

A machine can run chats of several users. `apps/daemon/src/actor.ts`: `ChatOwner { backendId, userId }`, `undefined` means the machine owner. `BackendTaskClient` forwards the owner as `x-clowdy-chat-owner`; the backend (`tasks.ts` `actorOf` and `assertMachineOwnerAccess`) accepts it only for an active member with workspace access on that machine, and records tasks and comments as `{ kind: 'agent', machineId, ownerUserId, chatId, runId }`. This is exactly the identity a personal-memory route needs: "whose personal memory is this run reading", resolved on the backend, not trusted from the daemon.

## Options for the home of personal memory

The user's requirement is "shared across the user's machines, in the cloud". The facts above give four honest shapes. This page does not choose.

| Option | How it works | Fits | Problems |
| --- | --- | --- | --- |
| A. User scope of the Space's own backend | New `user_memory` rows keyed by `(userId)` next to `scoped_settings` | Same code for local and Cloud; worker reaches it through an `ownerUserId` route | Different per backend: a user with spaces on the local backend and on Cloud has two separate personal memories. Contradicts "shared across all their projects" unless everything lives on one backend |
| B. User scope of the active remote only (Cloud or self-hosted), local backend when none | Daemon asks the `activeRemote` membership for personal memory whatever backend the project is linked to | One memory per user whenever signed in, follows them across machines | Needs this machine to hold a membership (paired machine) on that remote; the app's client credential is in main, the daemon only has a worker credential; a project on the local backend then makes cross-backend calls; signing in or out changes the home and needs a one-time merge of the local copy |
| C. Hosted in the canonical Personal Space (`personal_spaces`) | Personal memory = Space memory of the user's Personal Space on the chosen backend | No new scope, reuses space access, migration already merges Personal Spaces | Personal Space is also a normal Space with tasks, folders and optionally a different team; still per backend; `personal` merge semantics for notes need defining |
| D. Local backend only, no cloud | Simplest | Works offline | Fails the new requirement |

What the code does give for B: the daemon's `WorkerStore.memberships()` lists every backend this machine is paired with, and `ensureLocalWorkerPairing` / `pairThisComputer` show pairing is routine for the local backend and for Cloud when a Space is synced. A machine never paired with the active remote has no way to read it from the daemon. The renderer can always reach it, since main holds the client credential.

Cases to settle: user signed in to Cloud on laptop A but not on laptop B (B uses local personal memory); user on a self-hosted company backend and Cloud (single `activeRemote`; the other connection is ignored for this); a shared team machine (personal memory must be the chat owner's, never the machine owner's); sign-out (credential gone, memory unreachable: read last cache or none).
