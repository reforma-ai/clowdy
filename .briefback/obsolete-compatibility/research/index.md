# Pre-release compatibility audit

Task: CLO-728. Scope: identify compatibility that can be removed without losing data or breaking deployed components. This is a source inventory, not proof of the user's current stored settings or all external consumers.

## Findings and risk

- **Preserve — persistent history and rollback.** `apps/daemon/src/db/connection.ts` applies versioned migrations to databases and creates backups; `apps/daemon/src/db/migrations.ts` includes transformations of existing chats and completion state. `apps/desktop/src/main/daemonFiles.ts` and `ota.ts` restore migrated databases when a bundle fails. Removing these can lose history or prevent rollback.
- **Preserve pending data assessment — saved drafts.** `apps/desktop/src/renderer/stores/NewChatDrafts.ts:236` imports old file attachments from local storage into saved new-chat drafts. Removing it before confirming storage state can silently lose draft attachments. Tests cover independent drafts in `NewChatDrafts.test.ts:115`.
- **Decision needed — saved delegation settings.** `packages/protocol/src/commands.ts:171` describes legacy per-agent context settings that remain active; lines 235–299 resolve old role descriptions and model selections. `apps/desktop/src/renderer/features/settings/DelegationPage.tsx:214` exposes and changes those values, and `apps/daemon/src/runs/driver.ts:2059` applies them. Removal changes actual agent permissions and model choices, not just dead code.
- **Decision needed — old space defaults.** `packages/protocol/src/domain.ts:181` and `commands.ts:440` retain deprecated fields; new chats ignore them, but the API still accepts and stores them. Check remote clients and deployed daemons before removing the contract.
- **Preserve — shell/renderer and daemon skew.** `apps/desktop/src/shared/bridge.ts:326` explicitly marks optional methods for older shells; `apps/desktop/src/renderer/daemon/httpFileSystem.ts:101` and `apps/desktop/src/main/legacyWatch.ts` support legacy file watches. Their names alone do not establish obsolescence; shell OTA version compatibility and remote deployments require an explicit supported-version boundary.
- **Preserve pending external contract review.** `apps/daemon/src/engine/acp/v1.ts:90` interprets legacy model response shapes from external agent providers. `apps/daemon/src/browser/repl.ts:170` accepts string values from legacy callers. These have external producers, not just local preferences.
- **Candidate for focused investigation — local display preferences.** `apps/desktop/src/renderer/stores/UiStore.test.ts:771` documents old project-wide agent folding settings; `UiStore.test.ts:1228` covers old worktree layout. Confirm current writes, absence of surviving user data, and callers before removing any branch. Local preference reset still changes the user's settings and is not automatically safe.
- **Preserve pending history review.** `apps/daemon/src/runs/prompts.ts:290` recognizes an old first-message prefix; `apps/daemon/src/runs/completion.ts:118` handles migrated completion history. Old persisted messages can still depend on these paths.

## Coverage limits

Surveyed explicit legacy, migration and compatibility markers in desktop, daemon and protocol; this is not an exhaustive scan of unmarked aliases or every consumer. Did not inspect the user's storage, run application flows, inspect remote deployments, or establish released version support. A safe deletion needs caller and test inspection for its exact target.

## Removed in this slice

`apps/desktop/src/renderer/stores/UiStore.ts` no longer reads the old `sidePanelExpanded` boolean. Current writes use `sidePanelExpandedTabs` per tab. An old-only preference returns to the default width; chat and task data are unaffected. The current getter and setter remain in use. Independent review found no defects; it did not inspect the user's storage. `bunx vitest run src/renderer/stores/UiStore.test.ts` passed 98 tests after building the icons package in this worktree. Remote deployments and unmarked aliases remain unexamined.

## Further local preference audit

`UiStore.ts` already ignores project-wide agent folding keys; the current per-chat map remains active. Saved chat layouts now require both current grouping fields and a valid combination. Incomplete or obsolete worktree-only settings use the default layout; URL overrides still enforce the current nested layout invariant. The focused UiStore suite passed 98 tests, and independent review found no functional defects after this change.

`features/browser/browserPreference.ts` still reads the old `clowdy:browser:internal-links` key when `clowdy:browser:link-destinations` is absent. Current writes use the latter. This affects link routing rather than display, so it remains for a separate decision. `panelOrder.ts` normalizes current tabs and `sidebarWidth.ts` clamps current widths; both enforce live invariants. Draft attachments, source-control attribution, completion history and delegation choices remain untouched. This survey did not inspect private storage or remote deployments.
