# Per-space Autopilot profile overrides

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Scope Autopilot mode profiles per Space as overrides over the global daemon profiles, remove Configure from Settings > Chat, and let users apply the active mode tab to all spaces with confirmation from the Agent mode dialog.
**Approach:** Store per-space profile overrides on `ProjectSettings.autopilotProfiles` (updated via `project.update`) and merge `{ ...globalProfiles, ...spaceProfiles }` in both daemon and app resolution paths. Remove the Configure button from `NewChatChoices` in Settings > Chat while keeping the Configure modal accessible from the composer's Agent mode popover with a space-scope notice and an **Apply to all spaces** action that confirms before updating the active tab in global profiles and all spaces.
**Tasks:** `CLO-845`

**Decisions**

- Keep global `autopilotProfiles` in daemon `app_settings` (`settings.setAutopilotProfiles`) as the fallback base layer for untouched tabs and future spaces — preserves existing global setups without a destructive migration; revisit if global profiles should ever be removed completely.
- Store per-space overrides on `Project.settings.autopilotProfiles` via `project.update` and merge `{ ...globalProfiles, ...spaceProfiles }` per level (`off`, `safe`, `full`) — lets each Space override any mode tab independently without duplicating unedited tabs.
- Remove the **Configure** button from Settings > Chat (`NewChatChoices`) while keeping the default **Agent mode** selector (`Last used`, `Manual`, `Copilot`, `Autopilot`).
- In the Configure dialog, show a notice that settings apply only to the current space and an **Apply to all spaces** button; clicking it asks for confirmation, then applies only the active tab (`off`, `safe`, or `full`) to global `autopilotProfiles` and all spaces, leaving other mode tabs untouched.

**Reuse:** `project.update`, `settings.setAutopilotProfiles`, `clampAutopilotPolicyForLevel`, `preferencesFromAutopilotPolicy`, `openConfirmModal`, `toast` (`packages/protocol/src/domain.ts`, `packages/protocol/src/commands.ts`, `apps/daemon/src/domain/projects.ts`, `packages/components/src/modals`)

## Out of scope

- Destructive migration or removal of global `app_settings.autopilotProfiles`
- Copying all three tabs at once on **Apply to all spaces**
- Removing the **Agent mode** default selector from Settings > Chat

## Stage 1 — Protocol and daemon per-space Autopilot profiles

**Depends on:** None.
**Tasks:** `CLO-846`

**This stage:** Adds `autopilotProfiles?: Partial<AutopilotLevelProfiles>` to `ProjectSettings`, centralizes profile normalization and global+space merging in `@clowdy/protocol`, accepts `settings.autopilotProfiles` in `project.update`, and updates every daemon policy-resolution site and `fixtureTransport` to layer space overrides over global profiles.

- [x] Complete
  - [x] Protocol types, schemas, normalization, and merge helper in `@clowdy/protocol`
  - [x] Daemon `updateProject` normalization and per-space profile resolution across chats, runs, tools, forks, and PR triage
  - [x] Protocol, daemon, and fixture transport tests covering per-space overrides and global fallback

**Read**

- `packages/protocol/src/commands.ts` — `autopilotLevelProfilesSchema` and `project.update` schema
- `apps/daemon/src/db/appSettings.ts` — existing `normalizeAutopilotProfiles` logic to share
- `apps/daemon/src/db/projects.ts` — project row deserialization

**Files**

- `packages/protocol/src/domain.ts` — `ProjectSettings`, `normalizeAutopilotProfiles`, `resolveSpaceAutopilotProfiles`: add space `autopilotProfiles` field and shared normalization/merge helpers
- `packages/protocol/src/commands.ts` — `project.update` schema: allow `settings.autopilotProfiles` (`nullable().optional()`)
- `apps/daemon/src/db/appSettings.ts` — `normalizeAutopilotProfiles`: reuse shared helper from `@clowdy/protocol`
- `apps/daemon/src/domain/projects.ts` — `mergeSettings`: normalize `settings.autopilotProfiles` before persisting
- `apps/daemon/src/domain/chats.ts` — `createChat`, `setChatMode`, `setChatAutopilot`: merge global + project `autopilotProfiles`
- `apps/daemon/src/runs/service.ts` — `RunService.policyOf`: merge global + project `autopilotProfiles`
- `apps/daemon/src/runs/prTriage.ts` — `PrTriageService` poll sweep: merge global + project `autopilotProfiles`
- `apps/daemon/src/runs/tools.ts` — `allTools` (`allowAskUser`): merge global + project `autopilotProfiles`
- `apps/daemon/src/runs/fork.ts` — `forkChat`: merge global + project `autopilotProfiles`
- `packages/app/src/daemon/fixtureTransport.ts` — `project.update`: normalize `settings.autopilotProfiles` consistently with daemon
- `packages/protocol/src/commands.test.ts` — test `project.update` `autopilotProfiles` validation and `resolveSpaceAutopilotProfiles`
- `apps/daemon/test/autopilot.test.ts` — test per-space overrides over global profiles, `task.start`, `forkChat`, `tools`, and `setChatAutopilot`
- `apps/daemon/test/pr-triage.test.ts` — test PR triage honoring space-level `autopilotProfiles` overrides

**Done when:** Daemon and protocol tests verify that a space's `settings.autopilotProfiles` overrides global `autopilotProfiles` per mode tab while unedited tabs fall back to global profiles.
**Verify:** `(cd packages/protocol && bun run test src/commands.test.ts && bun run typecheck && bun run lint) && (cd apps/daemon && bun test test/autopilot.test.ts test/pr-triage.test.ts test/tools.test.ts --timeout 20000 && bun run typecheck && bun run lint)`
**Commits:**
- `e48da408f` `feat(protocol,daemon): add per-space Autopilot profile overrides` — checked: `packages/protocol` `commands.test.ts` (71 passed), `tsc --noEmit`, `biome check`; `apps/daemon` `autopilot.test.ts`, `pr-triage.test.ts`, `tools.test.ts` (143 passed), `tsc --noEmit`, `biome check`; independent review passed (`0` defects). Not checked: full monorepo test suite.

## Stage 2 — App UI space Autopilot configuration and Settings cleanup

**Depends on:** Stage 1.
**Tasks:** `CLO-847`

**This stage:** Removes the global **Configure** button from Settings > Chat, wires the composer's Agent mode popover and Configure dialog to edit only the active Space's overrides (inheriting global profiles for unedited tabs), and adds the space-scope notice plus **Apply to all spaces** button (active tab only, with confirmation modal and toast) along with i18n copy and tests.

- [x] Complete
  - [x] Remove Configure button from `NewChatChoices` / `ChatPage`
  - [x] Wire `RootStore`, `Composer`, `AutopilotToggle`, and `AutopilotPopover` for space-scoped profiles and active-tab **Apply to all spaces**
  - [x] Update `AutopilotConfigureDialog` with space notice, active-tab-only space override saving, and confirmed **Apply to all spaces**
  - [x] Add `en`, `ru`, `es` i18n copy, rebuild `@clowdy/i18n`, and update app tests

**Read**

- `packages/app/src/features/settings/projects/projectActions.ts` — `setProjectDefaults` and `perform` patterns
- `packages/components/src/modals/DialogLayout.tsx` — modal header, body, and actions structure

**Files**

- `packages/app/src/stores/RootStore.ts` — `profilesForProject`, `saveSpaceAutopilotProfiles`, `applyAutopilotProfileToAll`: resolve merged global+space profiles, save per-space overrides via `project.update`, and apply one active level to global + all spaces across active transports
- `packages/app/src/features/settings/NewChatChoices.tsx` — `NewChatChoices`: remove `onConfigureAutopilot` and its Configure button
- `packages/app/src/features/settings/ChatPage.tsx` — `ChatPage`: remove `onConfigureAutopilot` prop and `openAutopilotConfigureDialog` import
- `packages/app/src/features/chats/Composer.tsx` — `Composer`: pass space-resolved profiles, space overrides, `spaceName`, and `onSaveSpaceProfiles` / `onApplyProfileToAll` to `AutopilotToggle`
- `packages/app/src/features/chats/AutopilotToggle.tsx` — `AutopilotToggle`: forward `spaceName`, `spaceProfiles`, `onSaveSpaceProfiles`, and `onApplyToAllSpaces` to `AutopilotPopover`
- `packages/app/src/features/chats/AutopilotPopover.tsx` — `AutopilotPopover`: merge global + space profiles for preview/selection and open `AutopilotConfigureDialog` with space context
- `packages/app/src/features/chats/AutopilotConfigureDialog.tsx` — `AutopilotConfigureDialog`: edit space overrides on top of global fallback, render space notice and **Apply to all spaces** button with `openConfirmModal` and toast
- `packages/app/src/features/chats/AutopilotConfigureDialog.module.css` — layout styles for the space notice and **Apply to all spaces** footer
- `packages/i18n/messages/desktop/en.json` — add space notice, **Apply to all spaces**, confirmation, and toast strings
- `packages/i18n/messages/desktop/ru.json` — add Russian translations for the new strings
- `packages/i18n/messages/desktop/es.json` — add Spanish translations for the new strings
- `packages/app/src/features/settings/ChatPage.test.tsx` — verify Configure button is removed from Settings > Chat while Agent mode selector remains
- `packages/app/src/features/chats/AutopilotToggle.test.tsx` — test space-scoped overrides, global fallback for unedited tabs, space notice, and confirmed active-tab **Apply to all spaces**

**Done when:** Focused app tests, typechecks, Biome lint, and independent code review pass with Settings > Chat omitting Configure and Agent mode Configure editing per-space overrides plus confirming active-tab Apply to all spaces.
**Verify:** `(cd packages/i18n && bun run build && bun run lint) && (cd packages/app && bun run test src/features/settings/ChatPage.test.tsx src/features/chats/AutopilotToggle.test.tsx src/features/chats/chatModeMemory.test.ts src/features/chats/ComposerModel.test.tsx src/features/chats/ComposerDraft.test.tsx && bun run typecheck && bun run lint)`
**Commits:**
- `06de18fa6` `feat(app,i18n): scope Autopilot Configure to active space with Apply to all spaces` — checked: `@clowdy/i18n` build + `biome check`; `@clowdy/app` 7 focused test files (271 passed), `tsc --noEmit`, `biome check`; `apps/desktop` `tsc --noEmit`; independent review passed (`0` defects). Not checked: visual UI review in live app (Visual review disabled) and full monorepo test suite.
