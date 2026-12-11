# Compatibility audit, updated 2026-12-11

Task: CLO-728. Branch: `clowdy/dev` (commit `468854721`, which contains the earlier cleanup `6ad4be5cc`). Scope: current monorepo. This is a source inventory. It does not prove what the user's own storage holds, and it does not inspect a live app, remote deployments or the CLO-746 transport work. No source was edited in this pass. Stage plan: [stages.md](stages.md).

## What changed since the earlier note

- **Release tags exist.** The repository has shell tags `v0.1.2` to `v0.1.6` (current `apps/desktop/package.json` version is `0.1.6`). "Pre-release" in this audit means "no shell tag contains the code that wrote the old form". Items written by a tagged shell (v0.1.4 to v0.1.6) reached the user's installs and need a data decision, even though the user is the only consumer.
- **Browser link preference is already clean.** The earlier note said `browserPreference.ts` still reads `clowdy:browser:internal-links`. It does not: `f0653f293` removed it, and the file reads only `clowdy:browser:link-destinations`. A sub-agent report repeated the stale claim; it is wrong.
- **Two deprecated helpers have no callers.** `projectEngine` and `projectChatMode` in `packages/protocol/src/domain.ts:212,217` are referenced only by their own definitions.
- **Earlier removals stay.** `UiStore` no longer reads `sidePanelExpanded` or project-wide agent folding keys, and the chat-layout reader rejects obsolete formats (both in `6ad4be5cc`). They are integrated into `clowdy/dev`.

## Classification

- **(1) Removable obsolete behavior.** No current writer, no tagged shell writing it, or a cosmetic-only effect. Can go in a stage with focused checks.
- **(2) Active contract or valid optional feature.** Provider/external producers, version-skew protection, Windows or older-shell gates that a supported-version boundary must close first, or safety code. Keep.
- **(3) Persistent data.** Removing it would reset, drop or re-trigger user data (saved drafts, saved delegation choices, saved browser tabs, stored history, secrets, retention). Needs an explicit user decision; not removed by these stages.

## Inventory

### Category 1: removable with focused checks

| Location | What | Why removable |
| --- | --- | --- |
| `apps/desktop/src/renderer/features/sidePanel/mascotAppearance.ts:21-26` | `legacyColors` maps `Orange`, `Yellow`, `Mint`, `Purple` to current colors. Those names shipped in v0.1.4. | Effect is cosmetic: an unknown saved color falls back to the default. Tested by `CornerMascot.test.tsx` (no dedicated test). Note the shipped release. |
| `packages/protocol/src/domain.ts:212-219` | `projectEngine` and `projectChatMode` (`@deprecated`). | No callers in `apps`, `packages` or `scripts`. Deprecated fields in `ProjectSettings` (`:181-187`) are a separate decision (category 3 list). |
| `apps/daemon/src/git/branchMerge.ts:673,691` | `#removeLegacyTemporary` deletes disposable checkouts from an older merge flow when a merge aborts. | Only reached from the abort path; no writer creates the old checkout now. Leftovers on disk from an old flow would stay; disk-only effect. |

### Category 2: active or gated (keep; a boundary must close first)

- `packages/protocol/src/api.ts:16` `PROTOCOL_VERSION = 2` (exact match on guard and in the desktop health check); `packages/protocol/src/backend.ts:5` `BACKEND_PROTOCOL_VERSION = 1`. Version-skew protection. Keep.
- `apps/desktop/src/main/ota.ts:541` `compatible()`: protocol and `minShell` checks for OTA bundles. The only minimum-shell gate in the codebase. Keep.
- `apps/desktop/src/shared/bridge.ts:278,324-356` optional bridge members (`freeze`, `compactPreview`, `setDownloads`, `clearBrowsingData`, `nativeScroll`, `showNotification`, `notificationFailureDetails`, `setActiveChat`, `onControlRequested`), `bridge.ts:191` AppKit movement flag, `renderer/features/notifications/notificationToast.tsx:19-26` (`kind` guessed from text). These gate older shells. Removable only after a published `minShell` floor (see decisions).
- `apps/desktop/src/main/legacyWatch.ts`, `main/ipc.ts:220-293`, `renderer/daemon/httpFileSystem.ts:101-409`: pull-based watch as a workaround for the Chromium connection pool. Still needed. Transport-adjacent: defer to CLO-746.
- `apps/desktop/src/renderer/gestures/horizontalSwipe.ts:53`: DOM wheel fallback for Windows and older shells. Keep.
- `apps/desktop/src/renderer/features/chats/dictation/liveTranscript.ts:4`, `shared/speech.ts:37,81-82`: dictation fallback when `voiceActivity` is missing. Older-shell gate. Keep until floor.
- `apps/daemon/src/engine/acp/v1.ts:90,330-384,452-468`, `engine/acp/conversation.ts:102-158`, `providers/acp-options.ts:70-114`, `providers/models.ts:89`: ACP v1 agents report `models`/`modes`. External producers. Keep.
- `apps/daemon/src/providers/{antigravity,kimi,opencode,hermes,grok/account}.ts`: provider CLI quirks. Keep.
- `packages/protocol/src/agents.ts:84` (Git text-generation "legacy multi-selection" comment) and `workflows/schema.ts` `deprecated` keyword (standard JSON Schema vocabulary). No action.
- `apps/desktop/src/main/bundle.ts:197`, `daemonLifecycle.ts:76`, `daemonKeeper.ts:66`: remove Bun and ripgrep copies and replace daemons left by an earlier bundle. Active safety code. Keep.
- `apps/desktop/src/renderer/features/remote/remoteView.ts:115`, `shared/remoteState.ts:57`: version-mismatch display and validation. Transport. Defer to CLO-746.
- `apps/desktop/src/main/browser/browserAnnotationController.ts:575` "delivery-only compatibility" poll for a test fixture: check whether it is test-only before touching (cheap check; not in stages).

### Category 3: persistent data; user decision needed

- **Schema history.** `apps/daemon/src/db/connection.ts:43-96` (backup `<path>.bak-v<n>` before migrating, pruning), `db/migrations.ts` (migration list; row transforms at `:429`, `:631`, `:819-830`). Keep. Squashing would strand older databases.
- **OTA rollback.** `apps/desktop/src/main/ota.ts:230-254`, `daemonFiles.ts:21-42`. Keep.
- **Completion upgrade.** `completion_legacy_pending` (migration 47, `migrations.ts:819-830`), `runs/completion.ts:118-133`, `domain.ts:301` `legacyFinishedAt`, read by `ActivityStore.ts:131`, `UiStore.ts:475-512`, `notifyActivity.ts:29`. Removing re-notifies or re-orders old chats. Removable only after confirming no database below v47 still has the flag.
- **Prompt prefix.** `apps/daemon/src/runs/prompts.ts:292-296` `LEGACY_FIRST_MESSAGE_START = 'Follow clowdy:'`. Stored retry prompts and echoed titles still carry it.
- **Saved drafts and attachments.** `renderer/stores/NewChatDrafts.ts:239` (old `@new-chat` keys), `renderer/features/chats/existingChatJournal.ts:51-59` (old `composer-draft`/`composer-files` keys), `renderer/features/chats/composerFiles.ts:59` (old `composer-files` key fallback). Removing drops unsent drafts and attachments.
- **Attribution opt-out.** `renderer/features/changes/sourceControlPreferences.ts:57-78` imports a localStorage `false` into the daemon through `setPullRequestAttribution(false, true)` (`migrate` flag; daemon `http/routes.ts:426-430`, `db/appSettings.ts:94-110`). A user who opted out could silently opt back in if the import is removed before it ran.
- **Delegation choices.** `packages/protocol/src/commands.ts:172-188` (legacy per-agent `context`), `:236-244` (`LEGACY_ROLE_DESCRIPTIONS`, `isLegacyDelegationRole`), `:282-300` (legacy `settings[builtin.id]` and `profile.models`; deletes the key on write). Also `apps/daemon/src/runs/driver.ts:2059` and `engine/acp/session.ts:94-119` (apply saved `choice.context`, persisted in `DelegationSnapshot`), `renderer/features/settings/DelegationPage.tsx:214,249-321,660-670`. Removing silently lifts saved skill and MCP restrictions. Product decision.
- **Permission default.** `packages/protocol/src/agents.ts:266` `GLOBAL_PERMISSION_PRESETS` keeps legacy `ask` "so saved preferences remain intact". Removing resets saved global preferences.
- **Project legacy fields.** `packages/protocol/src/domain.ts:181-187` (`engine`, `chatMode`, `model`, `effort`, `@deprecated`), `commands.ts:440-443` (accepted and still clear stored legacy model and effort). Stored rows keep them; dropping the fields from the contract needs a data decision and a check of the desktop client.
- **Browser sessions.** `apps/desktop/src/main/browser/browserSessionStore.ts:33-34` still reads version 1 (no spaces, one selected tab). Version 1 was written by builds after the `v0.1.5` tag (embedded browser, `340af3abe`, is in `v0.1.5`), so saved tabs may exist.
- **Secrets.** `apps/daemon/src/engine/acp/secretBox.ts:27` returns unsealed values as-is. Removal makes hand-written or pre-encryption secrets unreadable.
- **Discard copies.** `apps/daemon/src/git/discardCopies.ts:7-32` and `daemon.ts:401` expire old recovery copies at startup. Removal leaves orphan folders.
- **Backend env.** `apps/daemon/src/backend/publicAuthConfig.ts:147-155` still reads `CLOWDY_BACKEND_PUBLIC_SIGNUP`, with a conflict check. Operators may still set it (`879ac9a10` is not in any tag). Operator decision.
- **Workspace removal.** `apps/daemon/src/domain/workspaceRemoval.ts:76,705` `expectedBranch` optional. Production caller `backend/worker/github.ts:71` passes it. It is a guard, not a legacy path. Keep unless the comment's "legacy callers" is shown to be obsolete.

### Transport overlap (CLO-746): excluded from stages

`renderer/daemon/httpTransport.ts` and `transport.ts` (protocol header at `:148`, `:1237`), `fixtureTransport.ts:2546`, `remote-check.ts` protocol probes, `backend/machines.ts`, `httpFileSystem.ts` (SSE watch), `remoteView.ts`, `remoteState.ts`, and the `migrate` plumbing that `httpTransport.ts:1181` calls. Coordinate with the CLO-746 owner before touching any of these.

### Browser REPL string input

`apps/daemon/src/browser/repl.ts:170` accepts string element references "for legacy callers". The REPL is generated for agents, so an agent-written script may still pass strings. Keep until the generated scripts are checked.

## Decisions needed (for the user)

1. **Saved delegation and project defaults.** Remove the legacy role context, legacy role descriptions and legacy project fields? Recommendation: drop them only after checking the current saved values with the user, since removal changes what agents may use.
2. **Drafts and attachments.** Remove the old draft-key imports? Recommendation: keep one more release, or confirm the user's storage has no `@new-chat` or `composer-*` keys.
3. **Attribution import.** Keep the `migrate` import? Recommendation: keep it until the user confirms the old opt-out was applied.
4. **Shell floor.** To drop older-shell gates (optional bridge members, notification `kind` guess, dictation and AppKit fallbacks), publish a bundle with `minShell` = 0.1.6 and have the user update any shell older than v0.1.6. Recommendation: yes, the user is the only consumer; say so before the bundle is published.
5. **Browser session v1, `LEGACY_FIRST_MESSAGE_START`, `completion_legacy_pending`.** Remove now, or after a database and saved-tab check? Recommendation: keep until checked.
6. **`CLOWDY_BACKEND_PUBLIC_SIGNUP`.** Does any deployment still set it? Recommendation: remove only if no deployment does.
7. **Discard-copy pruning.** Delete old recovery copies, or keep the prune? Recommendation: keep.

## Not checked

The user's stored preferences, drafts, delegation choices and database versions; remote deployments; released shell behavior beyond tags; full test suites. `projectEngine` and `projectChatMode` have no callers in the tree, but the protocol is consumed by the daemon and desktop, so the helper removal still needs a typecheck of all three packages.
