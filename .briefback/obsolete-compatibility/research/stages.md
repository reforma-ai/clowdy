# CLO-728 stages

Source: [index.md](index.md). No stage has been executed. Each stage is file-disjoint from the others, so they can run in any order or in parallel. None touches the CLO-746 transport files. Checks are focused; the full suite runs only at the end of an autopilot run, and the user decides on it otherwise.

## Ready now (category 1)

### S1. Drop the mascot color aliases

- **Files:** `apps/desktop/src/renderer/features/sidePanel/mascotAppearance.ts` only (delete `legacyColors` and its lookup; an unknown saved color falls back to `defaultColor`).
- **Outcome:** a saved value outside the current palette shows the default color. Nothing else changes.
- **Checks:** `bunx vitest run src/renderer/features/sidePanel/CornerMascot.test.tsx` in `apps/desktop`; `bun run lint` in `apps/desktop` for the file; typecheck of desktop.
- **Risk:** a user who chose `Orange`, `Yellow`, `Mint` or `Purple` (shipped in v0.1.4) loses that color and gets the default. Cosmetic only.
- **Not verified:** the user's stored value.

### S2. Remove the unused deprecated project helpers

- **Files:** `packages/protocol/src/domain.ts` only (delete `projectEngine` and `projectChatMode`, `:211-219`).
- **Outcome:** no change to any stored field or to the `ProjectSettings` schema; the fields stay `@deprecated`.
- **Checks:** `rg "projectEngine|projectChatMode"` returns nothing; typecheck of `packages/protocol`, `apps/daemon` and `apps/desktop`, since the protocol is shared. Run the protocol package's focused tests if any.
- **Risk:** low. A helper outside the tree (none known) would break at compile time, not at runtime.
- **Not in this stage:** the `engine`, `chatMode`, `model`, `effort` fields and the `commands.ts:440-443` handling (see D1).

### S3. Remove the old merge-checkout cleanup

- **Files:** `apps/daemon/src/git/branchMerge.ts` (delete `#removeLegacyTemporary` and the call at `:673`) and its focused tests, `apps/daemon/test/git-merge.test.ts` only if it asserts that cleanup.
- **Outcome:** aborting a merge no longer deletes a leftover disposable checkout from an older merge flow.
- **Checks:** `cd apps/daemon && bun test test/git-merge.test.ts --timeout 20000`, then `bun test test/git-merge.test.ts -t abort --timeout 20000`; daemon typecheck; Biome on the changed files.
- **Risk:** leftover folders from an old flow stay on disk. Check that the data folder holds none before removing; disk only, no user data.

## Needs a decision first (category 3 or gated by a boundary)

Each one lists the decision it needs, the stage it would become, and the files it would touch. Do not start them until the user answers.

- **D1. Saved delegation and project defaults.** `packages/protocol/src/commands.ts:172-188, 236-244, 282-300, 440-443`, `packages/protocol/src/domain.ts:181-187`, `apps/daemon/src/runs/driver.ts:2059`, `apps/daemon/src/engine/acp/session.ts:94-119`, `apps/desktop/src/renderer/features/settings/DelegationPage.tsx`. Decision: whether saved skill and MCP restrictions and legacy model choices can be dropped. Recommendation: first list the saved values for the user, then remove. Checks would include delegation settings and session tests in the daemon, plus the DelegationPage tests.
- **D2. Old drafts and attachments.** `apps/desktop/src/renderer/stores/NewChatDrafts.ts:236-243`, `renderer/features/chats/existingChatJournal.ts:51-59`, `renderer/features/chats/composerFiles.ts:59`. Decision: keep one more release, or confirm there are no stored `@new-chat` or `composer-*` keys. Checks: `NewChatDrafts.test.ts`, the chat journal tests.
- **D3. Attribution import.** `apps/desktop/src/renderer/features/changes/sourceControlPreferences.ts:57-78` plus the `migrate` flag in `apps/daemon/src/http/routes.ts:426-430` and `apps/daemon/src/db/appSettings.ts:94-110`. Touches the transport call `httpTransport.ts:1181` (CLO-746): do it in CLO-746's scope or after it lands. Decision: keep until the user confirms the old opt-out was applied.
- **D4. Old browser session format.** `apps/desktop/src/main/browser/browserSessionStore.ts:33-34` and its test `browserSessionStore.test.ts`. Decision: lose version 1 saved tabs (possible for builds since v0.1.5). Checks: `browserSessionStore.test.ts`.
- **D5. Old prompt prefix and completion upgrade.** `apps/daemon/src/runs/prompts.ts:292-296`; `apps/daemon/src/runs/completion.ts:118-133`; `completion_legacy_pending` in `db/migrations.ts:819-830`; the renderer readers in `ActivityStore.ts:131`, `UiStore.ts:475-512`, `notifyActivity.ts:29`. Decision: after checking that no database below migration 47 remains, and that old titles and retry prompts are gone. Checks: `apps/daemon/test/completion-upgrade.test.ts`, the prompts tests, UiStore and ActivityStore tests.
- **D6. Permission preset `ask`.** `packages/protocol/src/agents.ts:266`. Decision: whether to map a saved `ask` to the current preset. Checks: permission preset tests in the protocol and desktop.
- **D7. Backend public-signup variable.** `apps/daemon/src/backend/publicAuthConfig.ts:147-155`, `apps/daemon/test/backend-public-auth.test.ts`. Decision: whether any deployment still sets `CLOWDY_BACKEND_PUBLIC_SIGNUP`. Checks: `bun test test/backend-public-auth.test.ts --timeout 20000`.
- **D8. Shell floor.** Older-shell gates in `apps/desktop/src/shared/bridge.ts:191,278,324-356`, `renderer/features/notifications/notificationToast.tsx:19-26`, `renderer/features/chats/dictation/liveTranscript.ts:4`, `shared/speech.ts:37,81-82`, `renderer/gestures/horizontalSwipe.ts:53` (Windows still needs its fallback). Decision: publish a bundle with `minShell` 0.1.6 and have the user update older shells. Recommendation: yes. The OTA gate (`apps/desktop/src/main/ota.ts:541`) already enforces it. Checks: desktop typecheck, shell and bridge tests, and a check that the release script writes the floor.

## Keep, with the reason

- Schema migrations and backups (`apps/daemon/src/db/connection.ts`, `migrations.ts`), OTA rollback (`main/ota.ts`, `main/daemonFiles.ts`): protect stored history.
- ACP v1 model and mode shapes (`engine/acp/v1.ts`, `conversation.ts`, `providers/acp-options.ts`, `providers/models.ts`): external producers.
- Protocol and backend version headers, and the OTA protocol and `minShell` checks: version-skew protection.
- Bun, ripgrep and older-daemon cleanup (`main/bundle.ts`, `daemonLifecycle.ts`, `daemonKeeper.ts`): active safety code.
- Browser REPL string input (`apps/daemon/src/browser/repl.ts:170`): check generated scripts first; keep for now.

## Deferred to CLO-746

`apps/desktop/src/renderer/daemon/httpTransport.ts`, `transport.ts`, `fixtureTransport.ts`, `remote-check.ts` probes, `backend/machines.ts`, `renderer/daemon/httpFileSystem.ts` (SSE watch), `main/legacyWatch.ts`, `main/ipc.ts:220-293`, `renderer/features/remote/remoteView.ts`, `shared/remoteState.ts`. Coordinate with the CLO-746 owner first.

## Recommended order

1. S1, S2 and S3 together (three files in three packages; no shared files between them). Commit each on its own.
2. Wait for the user's answers to D1 to D8, then run each decided stage on its own.
3. Full test suite only at the end of an autopilot run, or when the user asks for it.
