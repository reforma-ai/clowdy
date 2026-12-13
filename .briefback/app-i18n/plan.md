# App Internationalization (`en`, `es`, `ru`)

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Tracker:** CLO-788

**Goal:** Internationalize Clowdy across Desktop (renderer and Electron main), shared UI packages, `apps/web`, and backend transactional emails with English (`en`) as source/fallback plus Spanish (`es`) and Russian (`ru`).

**Approach:** Create a shared `@clowdy/i18n` workspace package (`packages/i18n`) holding split domain catalogs in Inlang Message Format JSON (`packages/i18n/messages/<domain>/{en,es,ru}.json`) compiled by Paraglide JS v2 (`@inlang/paraglide-js`) into tree-shakable, dependency-free ESM functions and TypeScript declarations (`src/generated/`), plus a separate `@clowdy/i18n/react` MobX + React Aria `I18nProvider` wrapper. Have `apps/daemon` and `packages/protocol` emit structured message keys/error codes with parameters for client-side translation, store the active locale locally (`localStorage` + Electron `<userData>` via IPC) with OS/browser auto-detection and live switching, and pass active locale on auth/account requests for localized backend emails.

**Decisions**

- **Full-product scope (`en`, `es`, `ru`):** Localize Desktop renderer, Electron main (menus, tray, update/boot dialogs, browser prompts), shared packages (`@clowdy/components`, `@clowdy/file-manager`, `@clowdy/lib`), `apps/web`, and backend transactional emails (`mailLetter.ts`).
- **Message storage & format:** Store human-edited source strings in Inlang Message Format JSON split by domain (`packages/i18n/messages/{common,desktop,main,daemon,web,emails}/{en,es,ru}.json`) and compile them into typed ESM/TS modules in `packages/i18n` (`@clowdy/i18n`, `"license": "Apache-2.0"`) — keeps translators editing plain JSON, avoids `.json` static-serving restrictions in `apps/daemon/src/backend/web.ts`, and shares compiled functions cleanly across Vite 8, `Bun.build`, Bun runtime, and DOM-free `packages/file-manager`.
- **Paraglide JS v2 (`@inlang/paraglide-js`)** — compiles JSON catalogs into typed functions with native `Intl.PluralRules` (supporting Russian `one`/`few`/`many`/`other`) and avoids deep type recursion on TypeScript 7 (`@typescript/native`); revisit if Stage 1's toolchain spike hits an unresolvable Vite 8 or TypeScript 7 blocker (fallback: internal typed catalog under `@clowdy/lib/i18n`).
- **React Aria & `Intl` formatting:** Mount React Aria's `I18nProvider` at Desktop and Web roots (using its bundled `en-US`, `es-ES`, `ru-RU` packs) and replace hardcoded `'en-US'`/`'en-GB'`/`'en'` `Intl` calls and `count === 1` pluralizers with locale-aware `Intl` formatters and Paraglide plurals.
- **Daemon sends keys/codes; clients translate** — `apps/daemon` and `packages/protocol` emit message keys or error codes with parameters for provider `detail`, settings metadata, run-status/tool catalogs, and `CommandError`s, falling back to daemon English text for unknown keys; revisit only if headless API consumers later require server-rendered localized strings.
- **OS auto-detect, local persistence + main IPC, live switching:** Default to OS/browser locale (mapped to `en`, `es`, `ru`, fallback `en`), expose a Language selector in Desktop Settings → Appearance and Web Profile Settings, store locally (`localStorage` + mirrored JSON file in Electron `<userData>` via IPC), update `<html lang>`, and switch React UI live without reload.
- **Email language from client + account preference:** Desktop and Web send active locale on auth/account requests and save preferred email language on the signed-in account so backend emails match the user's chosen language.
- **Bundle shell strings in Electron main and rebuild menus/tray live** — Electron main bundles its compiled shell strings (updating with shell releases) and rebuilds app menus and tray live over IPC on language change; revisit if main-process copy needs OTA-only updates via renderer-pushed dictionaries.
- **Keep domain nouns and default statuses in English** — keep product nouns (`Worktree`, `Space`, `Autopilot`, `Skills`), persisted task defaults (`To do`, `In progress`, `Review`, `Done`, `Canceled`, `Blocked`), and `SKILL.md` descriptions in English while translating surrounding UI copy, avoiding mixed-language shared Spaces or DB migrations; revisit if users later request localized task statuses or skill catalogs.
- **Desktop labels after preview feedback** — keep right-hand tool names, On and Off, reasoning-effort labels, and the standard Git Fetch, Pull and Push labels in English. Translate the directional Merge menu entries and commit counts. Use “Сжать” for the Russian context-compaction action.
- **Copy style, fallback, and layout verification:** Enforce root `AGENTS.md`'s no-trailing-period rule on single-sentence `es`/`ru` UI copy (keeping Spanish `¿`/`¡` where natural), fall back to English per missing key during rollout, and verify compact headers/tabs against +15–35% expansion.

**Reuse:** `packages/styles/src/fonts.css` (existing `Onest` `Cyrillic`/`LatinExt` subsets), `react-aria` / `react-aria-components` `I18nProvider`, `apps/desktop/src/renderer/theme.ts` (pattern for `localStorage` + IPC sync), `apps/desktop/src/renderer/hotkeys/registry.ts` (non-Latin physical-key matching).

## Out of scope

- Right-to-left (RTL) layout mirroring (`es` and `ru` are LTR).
- Translating CLI/stdout developer logs, raw agent model output, `packages/system-skills` `SKILL.md` descriptions, or persisted database task statuses/domain nouns (`To do`, `In progress`, `Review`, `Done`, `Canceled`, `Blocked`, `Worktree`, `Space`, `Autopilot`).
- Cross-device syncing of UI locale via `app_settings` or `BackendSettings` (only account email language is persisted server-side).
- Adding `.json` static asset serving to `apps/daemon/src/backend/web.ts`.

## Stage 1 — Toolchain spike and `@clowdy/i18n` package foundation

**Depends on:** None.

**This stage:** Validates Paraglide JS v2 (`@inlang/paraglide-js`) and React Aria locale pruning against Clowdy's TypeScript 7 (`@typescript/native`), Vite 8, `vite-plugin-babel` (`observingComponentsPlugin`), `Bun.build`, Bun runtime, and Biome rules before any mass string extraction begins. Establishes `packages/i18n` (`@clowdy/i18n`) with split domain JSON catalogs (`messages/{common,desktop,main,daemon,web,emails}/{en,es,ru}.json`), DOM-free generated message functions + locale formatting helpers (`Intl.PluralRules`, `Intl.DateTimeFormat`, `Intl.RelativeTimeFormat`, `Intl.ListFormat`), and a separate `@clowdy/i18n/react` subpath for MobX-reactive locale state and React Aria `I18nProvider`.

- [x] Complete
  - [x] Spike Paraglide JS v2 CLI compile (`@inlang/paraglide-js`) and `@react-aria/optimize-locales-plugin` (if compatible with Vite 8; otherwise document bundle size without it) against `tsc --noEmit`, `vite build`, `Bun.build`, and `bun test`.
  - [x] Create `packages/i18n` (`"license": "Apache-2.0"`) with `project.inlang/settings.json` (`baseLocale: "en"`, `locales: ["en", "es", "ru"]`, array `pathPattern` over the six domain directories), empty/starter `{en,es,ru}.json` files, `src/index.ts` (DOM-free core + locale detection/normalization + `Intl` formatters), and `src/react.tsx` (`LocaleProvider` + React Aria `I18nProvider` + MobX observable locale state).
  - [x] Configure `packages/i18n/turbo.json` (`dev:prepare` / `build` dependency pattern like `@clowdy/icons`), `biome.json` (`packages/file-manager` allowlist includes `@clowdy/i18n`, formatter excludes `packages/i18n/src/generated/**`), and regenerate `THIRD-PARTY-LICENSES.md` if production deps changed (`./clowdy licenses`).

**Read**

- `.briefback/app-i18n/research/tooling-and-libraries.md` — stack versions, React Aria `I18nProvider`, and Paraglide v2 evaluation
- `packages/icons/package.json` — generated-package `build` and `dev:prepare` script pattern
- `biome.json` — import boundaries for `packages/file-manager` and `apps/daemon`, plus generated-file exclusions
- `bunfig.toml` — 3-day `minimumReleaseAge` policy when adding dependencies

**Files**

- `packages/i18n/package.json` — create: dedicated generated workspace package (mirrors `packages/icons/package.json` rather than `packages/lib` which has no build step and `react` peerDependencies)
- `packages/i18n/tsconfig.json` — create: workspace TypeScript config extending `@clowdy/config-typescript`
- `packages/i18n/project.inlang/settings.json` — create: Inlang project config defining `en`/`es`/`ru` and `pathPattern` array for split domain JSON files
- `packages/i18n/messages/{common,desktop,main,daemon,web,emails}/{en,es,ru}.json` — create: canonical split JSON catalogs (`common` seeded with smoke-test keys including Russian 4-form plural `one`/`few`/`many`/`other`)
- `packages/i18n/src/index.ts` — create: DOM-free locale resolution (`resolveSupportedLocale`), active locale getter/setter without page reload, and shared `Intl` date/relative/list formatters
- `packages/i18n/src/react.tsx` — create: `@clowdy/i18n/react` subpath exporting `LocaleProvider` (MobX observable + React Aria `I18nProvider`) and `useAppLocale`
- `biome.json` — `overrides`: permit `@clowdy/i18n` and `@clowdy/i18n/**` in `packages/file-manager/**`, exclude `packages/i18n/src/generated/**` from formatter
- `THIRD-PARTY-LICENSES.md` — regenerate via `./clowdy licenses` if runtime dependencies are added

**Done when:** `packages/i18n` builds compiled JS + `.d.ts` outputs via Turbo `build`/`dev:prepare`, passes `lint` and `typecheck` across TS 7 and Biome, and a unit test verifies `es` and `ru` plural selection (`one`, `few`, `many`, `other`) plus live locale state reactivity without DOM reload.

**Verify:** `bunx turbo run build lint typecheck test --filter=@clowdy/i18n` and `bunx turbo run dev:prepare --filter=@clowdy/i18n`. Regenerate notices with `./clowdy licenses` when production dependencies change.

**Toolchain evidence:** On macOS arm64 with Bun 1.4.4 and Node 26.14.0, Paraglide 2.29.3 compiled all six catalogs with declaration output. TypeScript 7, Biome, and the eight new Vitest cases passed. A synthetic Bun test passed and ran a standalone `Bun.build` Node bundle that rendered Russian explicitly. A synthetic Vite 8.3.8 build with the desktop/web Babel observer and React plugins passed with and without locale pruning. The calendar fixture's bundled JS dropped from 379.46 kB to 358.90 kB (117.63 to 112.36 kB gzip). Output contained English, Spanish, and Russian Calendar labels and dropped the French Calendar labels. Apply pruning when mounting each app's locale provider so their locale sets match. App builds and interactive UI are covered by subsequent stages. `./clowdy licenses` completed with no tracked change.

**Commits:** `30bb8e09b` adds the compiled catalogs, locale helpers, provider, and build integration. Independent review and the forced combined Turbo gate passed. The review routed both build and dev preparation through the same compiler task.

## Stage 2 — Shared UI packages and shared formatters

**Depends on:** Stage 1.

**This stage:** Migrates `@clowdy/lib`, `@clowdy/components`, and `@clowdy/file-manager` to `@clowdy/i18n` so every shared widget, empty state, modal, markdown toolbar, diff counter, file-tree control, and date/relative-time formatter obeys the active locale without violating `packages/file-manager`'s DOM-free core rules or `apps/daemon`'s `@clowdy/lib` subpath rule.

- [x] Complete
  - [x] Replace hardcoded English strings and `'en-US'`/`count === 1` pluralizers in `@clowdy/lib` (`date.ts`, `string.ts`, `errors.ts`) with locale-aware formatters from `@clowdy/i18n` (keeping `packages/lib` React/DOM-free on non-React subpaths).
  - [x] Extract all hardcoded UI copy in `@clowdy/components` (`ConfirmModal.tsx`, `Select.tsx`, `Toast.tsx`, `ModalTitle.tsx`, `Tag.tsx`, `TabStrip.tsx`, `Loader.tsx`, `Spinner.tsx`, `MermaidDiagram.tsx`, `MarkdownToolbar.tsx`, `MarkdownEditor.tsx`, `Attachment.tsx`, `DiffStat.tsx`, etc.) into `packages/i18n/messages/common/{en,es,ru}.json`.
  - [x] Extract all copy in `@clowdy/file-manager` core (`FileOperations.ts`, `FileManager.ts`, `Explorer.ts`, etc. using DOM-free `@clowdy/i18n` imports) and `src/react/` (`FileManagerView.tsx`, `EditorArea.tsx`, `ExplorerMenu.tsx`, `extensions.ts`) into `packages/i18n/messages/common/{en,es,ru}.json`.

**Read**

- `.briefback/app-i18n/research/surfaces-and-copy.md` — inventory of `@clowdy/components`, `@clowdy/file-manager`, and `@clowdy/lib` copy and `biome.json` constraints
- `.briefback/app-i18n/research/fonts-formatting-and-settings.md` — `Intl` and pluralization inventory in `packages/lib`
- `packages/components/AGENTS.md` — component conventions and React Aria patterns
- `packages/file-manager/AGENTS.md` — DOM-free core vs `src/react` architecture

**Files**

- `packages/lib/package.json`, `packages/components/package.json`, `packages/file-manager/package.json` — add `@clowdy/i18n: workspace:*` dependency
- `packages/lib/src/date.ts`, `packages/lib/src/string.ts`, `packages/lib/src/errors.ts` — `formatChatDayLabel`, `formatRelativeDate`, `plural`, unknown-error fallback
- `packages/components/src/modals/ConfirmModal.tsx`, `Select/Select.tsx`, `Toast/Toast.tsx`, `Modal/views/ModalTitle.tsx`, `Tag/Tag.tsx`, `TabStrip/TabStrip.tsx`, `Loader/Loader.tsx`, `Spinner/Spinner.tsx`, `MermaidDiagram/MermaidDiagram.tsx`, `DiffStat/DiffStat.tsx` (and markdown/attachment components found during implementation) — replace hardcoded strings with `@clowdy/i18n` messages
- `packages/file-manager/src/FileManager.ts`, `FileOperations.ts`, `react/FileManagerView.tsx` (and sibling core/react files with UI copy) — replace hardcoded strings with `@clowdy/i18n` messages
- `packages/i18n/messages/common/{en,es,ru}.json` — populate `common` keys for `en`, `es`, and `ru`

**Done when:** `@clowdy/lib`, `@clowdy/components`, and `@clowdy/file-manager` contain no hardcoded user-facing English strings (aside from settled English domain terms), pass Biome boundary checks, and pass their Vitest suites in `en`, `es`, and `ru`.

**Verify:** `bunx turbo run lint typecheck test --filter=@clowdy/lib --filter=@clowdy/components --filter=@clowdy/file-manager`

**Commits:** `ede599b34` localizes shared controls, date and error copy, file operations, and editor panels. On macOS arm64 the independent review's scoped Turbo lint, typecheck, and test gate exited 0 across 11 tasks with 525 passing tests. The CodeMirror test changes language with a search panel open and checks that the query and selection survive. The former two-form plural helper remains available until its active Desktop callers migrate in Stage 5. Visual verification remains part of Stage 6.

## Stage 3 — Protocol and daemon message keys, error codes, and email localization

**Depends on:** Stage 1.

**This stage:** Implements the settled daemon-keys/client-translates boundary and localized backend transactional emails. Adds optional structured message keys/parameters to protocol models and `CommandError`/`BackendError`, migrates daemon-emitted UI copy (`detail`, `AgentSetting`, `PERMISSION_PRESET_NAMES`, `DEFAULT_DELEGATION_ROLES`, `DOC_SOURCES`, `STOPPED_TOOL`, `runs/limits.ts`, `runs/service.ts` run-interrupted notices) while keeping `DEFAULT_STATUSES`, `BLOCKED_LABEL`, `DEFAULT_CHAT_TITLE`, and `SKILL.md` in English, and updates backend account/auth flows plus `mailLetter.ts` to send `en`/`es`/`ru` emails based on client locale and saved account preference.

- [x] Complete
  - [x] Add structured message descriptors (`{ key, values? }` / error subcodes) alongside English fallback text in `packages/protocol` (`agents.ts`, `commands.ts`, `docSources.ts`, `domain.ts`, `api.ts`) and `apps/daemon/src/errors.ts`.
  - [x] Update daemon emitters (`apps/daemon/src/providers/*.ts`, `engine/acp/catalog.ts`, `runs/limits.ts`, `runs/service.ts`, `runs/notices.ts`, `runs/native.ts`, `http/routes.ts`) to attach message keys/params while preserving readable English fallback strings for logs/unknown keys and leaving `DEFAULT_STATUSES`, `BLOCKED_LABEL`, `DEFAULT_CHAT_TITLE`, and `SKILL.md` unchanged.
  - [x] Add `preferred_locale` storage on backend accounts (`apps/daemon/src/backend/store.ts` schema migration + helper), accept `Accept-Language` / explicit locale on auth, registration, password-reset, and email-change endpoints (`publicAccounts.ts`, `server.ts`), and localize `mailLetter.ts` + `publicAccounts.ts` email copy via `@clowdy/i18n` (`messages/emails/{en,es,ru}.json`).
  - [x] Populate `packages/i18n/messages/daemon/{en,es,ru}.json` and `packages/i18n/messages/emails/{en,es,ru}.json`.

**Read**

- `.briefback/app-i18n/research/surfaces-and-copy.md` — daemon/protocol UI surfaces and transactional email inventory
- `apps/daemon/src/backend/publicAccounts.ts` — registration, password recovery, and email-change mail callers
- `apps/daemon/src/backend/mailLetter.ts` — `BackendLetter` and `renderLetterHtml`
- `apps/daemon/src/backend/store.ts` — SQLite schema versioning and account tables

**Files**

- `apps/daemon/package.json`, `packages/protocol/package.json` — add `@clowdy/i18n` where daemon renders emails / shared protocol descriptors if needed (keeping `apps/daemon` free of root `@clowdy/lib` imports)
- `packages/protocol/src/agents.ts`, `commands.ts`, `docSources.ts`, `domain.ts`, `api.ts` — add optional `detailMessage`, `labelMessage`, `descriptionMessage`, and structured error metadata alongside English fallbacks
- `apps/daemon/src/errors.ts`, `runs/limits.ts`, `runs/service.ts`, `runs/notices.ts`, `runs/native.ts`, `providers/*.ts`, `engine/acp/catalog.ts`, `http/routes.ts` — emit structured message keys + params with English fallback
- `apps/daemon/src/backend/store.ts`, `publicAccounts.ts`, `mailLetter.ts`, `server.ts` — persist account `preferred_locale`, read request locale (`Accept-Language` / payload), and render localized `BackendLetter` HTML/text with dynamic `<html lang>`
- `packages/i18n/messages/{daemon,emails}/{en,es,ru}.json` — populate `daemon` and `emails` keys for `en`, `es`, and `ru`

**Done when:** Protocol schemas validate optional message keys/params, daemon unit tests verify key emission without breaking existing English fallback assertions, and backend mail tests verify `en`, `es`, and `ru` email subject/body rendering and persisted account locale preference. Stage 5 supplies Spanish and Russian daemon copy for the catalog keys established here. Dynamic provider output retains its fallback text.

**Verify:** `bunx turbo run lint typecheck --filter=@clowdy/protocol --filter=@clowdy/daemon && cd apps/daemon && bun test test/backend-mail.test.ts test/backend-public-auth.test.ts test/limits.test.ts --timeout 20000`

**Commits:** `6cad89954` adds structured daemon messages and localized transactional email. The v28 database migration applies both locale columns in one audited transaction and makes a private backup. See `apps/daemon/I18N-CONTRACT.md` for request handling and descriptor semantics. `91369afb0` fixes existing TypeScript mismatches in the browser fixtures and Desktop HTTP wrappers so the affected packages can be checked together.

**Verification:** Final daemon and protocol lint and typecheck passed on macOS arm64. An earlier focused auth, mail, limits and provider run passed 140 tests, with affected provider reruns of 41 and 15 passing. Independent review passed 49 backend migration/auth/transport tests, 28 usage-limit tests, and 65 protocol tests after its fixes. The separate type-fix check passed 66 Desktop transport tests and 84 daemon browser tests. One isolated Electron case failed its host pointer-stability assertion. Live external mail delivery and a real account upgrade remain untested.

## Stage 4 — Desktop locale store, IPC bridge, Settings UI, and Electron main shell

**Depends on:** Stage 1.

**This stage:** Wires the OS-auto-detected, locally persisted, live-switching locale flow in `apps/desktop` and localizes all shell-bound Electron main surfaces (`menu.ts`, `nativeActivity.ts` tray, `contextMenu.ts`, `updater.ts`, `appUpdates.ts`, `bootWindow.ts`, `daemonDialog.ts`, `index.ts`, `backends/signIn.ts`, `browser/*.ts`). Mirrors the `clowdy:theme` -> `setThemeSource` pattern: renderer writes `localStorage` (`clowdy:locale`) and syncs over IPC to Electron `<userData>/preferences.json`, while main initializes early dialogs from `<userData>/preferences.json` or `app.getLocale()` and rebuilds application menus and the tray live whenever the renderer changes language.

- [x] Complete
  - [x] Create renderer locale module (`apps/desktop/src/renderer/locale.ts`: auto-detect OS/browser locale via `navigator.language`, persist `'clowdy:locale'` in `localStorage`, update `<html lang>`, sync via IPC, expose MobX observable state for live switching) and mount `<LocaleProvider>` in `apps/desktop/src/renderer/App.tsx` and `annotation-overlay.tsx` (with `initLocale()` in `main.tsx`).
  - [x] Add Language selector (System/auto + English, Español, Русский) to `apps/desktop/src/renderer/features/settings/AppearancePage.tsx`.
  - [x] Add `getLocale` / `setLocale` IPC channels in `apps/desktop/src/shared/bridge.ts`, `preload/index.ts`, and `main/ipc.ts` backed by `<userData>/preferences.json` (plus `app.getLocale()` fallback for pre-renderer startup).
  - [x] Localize Electron main (`menu.ts`, `contextMenu.ts`, `nativeActivity.ts`, `updater.ts`, `appUpdates.ts`, `bootWindow.ts`, `daemonDialog.ts`, `index.ts`, `backends/signIn.ts`, `browser/browser.ts`, `browserPermissions.ts`, `browserDevices.ts`, `browserCapture.ts`, `remote/sweep.ts`) using `@clowdy/i18n` (`messages/main/{en,es,ru}.json`), and wire live rebuilds of `createAppMenu` and `NativeActivity` tray on IPC locale changes.

**Read**

- `apps/desktop/AGENTS.md` — desktop main/preload/renderer architecture and release notes
- `.briefback/app-i18n/research/surfaces-and-copy.md` — Electron main inventory (menus, tray, boot, updater, browser prompts)
- `apps/desktop/src/renderer/theme.ts` — reference pattern for `localStorage` + IPC main sync
- `apps/desktop/src/main/menu.ts`, `nativeActivity.ts`, `ipc.ts` — menu/tray construction and IPC handlers

**Files**

- `apps/desktop/package.json` — add `@clowdy/i18n: workspace:*`
- `apps/desktop/src/renderer/locale.ts` — create: cannot live in `theme.ts` because locale state manages React/MobX live switching, `navigator.language` mapping, and IPC sync independently of CSS theme tokens
- `apps/desktop/src/renderer/main.tsx`, `App.tsx`, `annotation-overlay.tsx` — initialize locale and wrap React roots with `<LocaleProvider>`
- `apps/desktop/src/renderer/features/settings/AppearancePage.tsx` — add Language setting row
- `apps/desktop/src/shared/bridge.ts`, `apps/desktop/src/preload/index.ts` — add `setLocale` / `getLocale` IPC contract on `DesktopBridge`
- `apps/desktop/src/main/locale.ts` — create: main-process preference persistence (`<userData>/preferences.json`), `app.getLocale()` resolution, and active main-process locale accessor
- `apps/desktop/src/main/ipc.ts`, `index.ts`, `menu.ts`, `contextMenu.ts`, `nativeActivity.ts`, `updater.ts`, `appUpdates.ts`, `bootWindow.ts`, `daemonDialog.ts`, `backends/signIn.ts`, `browser/browser.ts`, `browser/browserPermissions.ts`, `browser/browserDevices.ts`, `browser/browserCapture.ts`, `remote/sweep.ts` — localize strings and rebuild app menu/tray on locale change
- `packages/i18n/messages/main/{en,es,ru}.json` — populate `main` keys for `en`, `es`, and `ru`

**Done when:** Switching language in Settings → Appearance switches `<html lang>`, React Aria locale, and Electron main menus/tray immediately without reload, persists across restarts (including pre-renderer boot/daemon dialogs), and `apps/desktop` main bundle (`Bun.build`) and renderer build both succeed.

**Verify:** `bunx turbo run lint typecheck --filter=@clowdy/desktop && cd apps/desktop && bun run build:app && bun run test`

**Commits:** `448a33c7a` switches the renderer, annotation views, and shell without reload, mirrors preferences through IPC, and builds catalogs on a clean shell build. It also preserves language selection when moving from an older shell that stored it only in the renderer.

**Verification:** On macOS arm64 at `ede599b34` with the Stage 4 diff and concurrent daemon work, the scoped diff passed Biome, Desktop typecheck passed, five focused files passed 85 tests, and `bun run --cwd apps/desktop build:app` built the thin shell. Vite built the Desktop renderer with three React Aria locales. An isolated Electron fixture with the actual packaged preload, locale IPC, and native application menu switched to Spanish from Appearance, switched to Russian over IPC, and restored Russian in the native menu before a renderer started after relaunch. The fixture stubbed unrelated app services. Windows, interactive tray behavior, and broader layout acceptance remain to be checked. Package-wide lint reported baseline findings in `BranchMergeDialog.tsx` and the browser observation fixture.

**Browser popup follow-up:** `17429931b` sends the active locale to the native popup and refreshes its labels over IPC. The thin shell and scoped main/preload typecheck passed. The same isolated macOS popup updated its toolbar, address placeholder and existing invalid-address message across English, Spanish and Russian while retaining the page title.

## Stage 5 — Desktop renderer copy migration and Spanish/Russian rollout

**Depends on:** Stage 2, Stage 3, Stage 4.

**This stage:** Migrates the Desktop renderer (~507 files with UI text hits) onto `@clowdy/i18n` (`messages/desktop/{en,es,ru}.json`) and wires client-side translation of daemon message keys/error codes from Stage 3. Runs a pilot over `shell/`, `shared/`, and `features/settings/` first to validate ergonomics, test updates, and layout tolerances before fanning out across all remaining renderer features (`chats`, `tasks`, `changes`, `agents`, `browser`, `backends`, `stream`, `sidePanel`, `remote`, `worktrees`, `files`, `terminal`, `openWith`, `servers`, `quickSearch`, `sideChats`, `notifications`, `hotkeys`).

- [ ] Complete
  - [x] Pilot: migrate `apps/desktop/src/renderer/shell/`, `shared/` (`time.ts`, `runStatus.ts`, daemon error/detail translation helper), and `features/settings/` (keeping domain nouns/statuses and `SKILL.md` descriptions in English), and verify live switching + existing tests.
  - [ ] Migrate remaining Desktop renderer areas (`features/chats`, `tasks`, `changes`, `agents`, `browser`, `backends`, `stream`, `sidePanel`, `remote`, `worktrees`, `files`, `terminal`, `openWith`, `servers`, `quickSearch`, `sideChats`, `notifications`, `hotkeys` where `group` display labels decouple from `GROUP_ORDER` keys) into `packages/i18n/messages/desktop/{en,es,ru}.json`.
  - [ ] Replace remaining renderer hardcoded `'en-US'`/`'en-GB'`/`'en'` `Intl` calls (`time.ts`, `taskView.ts`, `DelegationPage.tsx`, `skillView.ts`, `ArchiveView.tsx`, `StreamView.tsx`) and `count === 1` pluralizers (`projectView.ts`, `toolGroups.ts`, `ViewedImages.tsx`, `gitSummary.ts`, etc.) with locale-aware formatters and Paraglide plurals.
  - [x] Complete `es` and `ru` translations in `messages/{common,desktop,main,daemon}/{en,es,ru}.json` for the migrated copy and update affected renderer tests.

**Read**

- `.briefback/app-i18n/research/surfaces-and-copy.md` — feature file breakdown, `hotkeys/helpEntries.ts` group keys, `RUN_STATUS_VIEW`, `fixture*.ts` boundary
- `.briefback/app-i18n/research/fonts-formatting-and-settings.md` — list of hardcoded `Intl` calls and `count === 1` pluralizers
- `AGENTS.md` — single-sentence no-trailing-period copy rule and `@clowdy/components/List` conventions

**Files**

- `apps/desktop/src/renderer/shared/time.ts`, `shared/runStatus.ts`, `shared/i18nDaemon.ts` (`create`: daemon key/error-code translator with English fallback; cannot live in `@clowdy/i18n` directly if it maps Desktop-specific HTTP/command error contexts, or live in `renderer/shared/` alongside `runStatus.ts`)
- `apps/desktop/src/renderer/shell/**`, `hotkeys/registry.ts`, `hotkeys/helpEntries.ts`, `stream/**`, `features/**` — extract UI copy to `@clowdy/i18n` (`messages/desktop`) and use locale-aware `Intl`/plural helpers
- `packages/i18n/messages/desktop/{en,es,ru}.json` — populate `desktop` keys for `en`, `es`, and `ru`

**Done when:** All Desktop renderer features render in `en`, `es`, and `ru` with live switching, daemon keys/error codes translate client-side with English fallback, hardcoded `'en*'` `Intl` and `count === 1` helpers are gone, and Desktop `lint`, `typecheck`, `build:app`, and `test` pass.

**Verify:** `bunx turbo run lint typecheck test --filter=@clowdy/desktop && cd apps/desktop && bun run build:app`

**Commits:** `d08bc1c77` translates the 135 daemon messages into Spanish and Russian. Removed two duplicate Hermes quota keys and fixed three messages whose source contained extracted code. Catalog key/placeholder parity, Biome, the catalog build, generated-message checks, and 72 scoped HTTP, sign-in and Hermes tests passed on macOS arm64. `26409b689` adds the generated daemon lookup and localizes the initial Desktop shell, Settings, and shared pilot. On macOS arm64 the independent review passed the catalog build, package and Desktop typechecks, 204 focused tests, scoped lint, and the renderer build. `7790e0475` updates two obsolete mascot fixture expectations after their failure was reproduced at the pre-pilot baseline. Interactive Electron acceptance and the remaining renderer copy are open.

**Rollout in progress:** The Settings, Conversation, Workspace, and Connections fragments are integrated. All three Desktop locales have matching keys and placeholders. Removed translations evaluated at import time and separated translated labels from shortcut group IDs, branch group membership, worktree status, and focus selectors. The main shared modal root now supplies the active React Aria locale.

**Commits:** `f8cef63fb` integrates the catalog batches and live renderer fixes and marks localization as a preview. `c4d280734` migrates additional labels, descriptions, confirmations, plurals, dates, and error displays, and fits the localized side-rail captions.

**Integration evidence for `f8cef63fb`, macOS arm64:** Catalog compilation, lint of 361 affected files, and all ten tasks in the eight-package Turbo typecheck gate passed. The first full Desktop run passed 9,518 tests and exposed 88 failures before integration fixes. The affected renderer rerun passed 6,197 tests with three failures reproduced at the pre-rollout commit in BrowserVisuals, ComposerQuote, and EnrolledSpace. The detached baseline also reproduced all 20 SSH fixture failures from the full run. In an isolated Electron profile, Appearance switched to Spanish, native IPC switched to Russian, shortcut titles changed live in all three languages, and the Russian native menu restored at relaunch before renderer startup. Settings navigation at 192 px measured no horizontal overflow in any locale. A Russian Delegation screenshot at 980 px showed clipped labels on the underlying rail, prompting shorter visible captions with full accessible names. The remaining source-copy audit and acceptance of the updated rail are open.

**Follow-up evidence for `c4d280734`, macOS arm64:** The affected 317-file renderer rerun again passed 6,197 tests with the same three baseline failures. Focused runs passed 227 rich-copy tests, 108 chat-thread and project tests, and 151 and 322 tests across the final Settings, shortcut, notification, and editor changes. Desktop typecheck and the final production renderer build passed. In the rebuilt isolated Electron fixture at 980 px, all eight rail captions fit in English, Spanish, and Russian, and the 192 px navigation list continued to fit. Shortcut titles and native menus switched live, and the Russian preference persisted through restart. The fixture stubs unrelated IPC handlers. The static JSX copy pass is complete for the audited labels and descriptions. A separate source audit still found first-party strings built in TypeScript expressions, notably in Git and worktree actions, chat and task menus, and some Settings notices. Unknown provider output, raw errors, fixture data, and the agreed English product nouns are outside that remaining copy sweep.

**Expression copy follow-up:** `117f90667` integrates the workspace and app fragments for action feedback, tool activity, settings notices, dialogs and accessibility. It keeps tool grouping and branch picker IDs independent of display text. On macOS arm64, the 392-file renderer run passed 6,992 tests. It surfaced 15 regressions in English action and accessibility copy, all resolved in the 367-test recheck. The remaining three failures were reproduced before the rollout in BrowserVisuals, ComposerQuote and EnrolledSpace. A separate rerun passed all 23 picker tests, including a locale change with a picker open. Desktop lint, typecheck, thin shell and Vite builds passed. The rebuilt isolated Electron fixture repeated Settings switching, native menu and restart persistence checks, and measured all eight rail labels and the Settings navigation at 980 px in all three languages. The fixture used the actual packaged preload and stubbed other IPC services.

**Final affected checks:** `09d08ca4a` removes the dependency on the English filter label when restoring focus after discarding a diff and localizes Find results, task activity and stash guidance. The 229 focused tests passed, including focus recovery in English, Spanish and Russian. `ceb47342d` localizes Git, worktree and project settings refusals. All 997 affected tests passed. Catalog compilation, Desktop typecheck, production Vite build, scoped Biome and whitespace checks passed. The Desktop catalog has 2,872 entries per locale, with matching keys and placeholders across all six domains. Exhaustive acceptance of every Desktop surface and the full post-integration suite remain open.

## Stage 6 — `apps/web` localization, account locale forwarding, and full visual/integration verification

**Depends on:** Stage 1, Stage 2, Stage 3.

**This stage:** Localizes the collaboration web SPA (`apps/web`, ~19 files with UI copy) and connects auth/profile flows to backend email localization from Stage 3. Finishes with cross-app verification: `apps/web` static asset/CSP validation under `apps/daemon/src/backend/web.ts`, integrated workspace `lint`/`typecheck`/`build`/tests, and a visual check of `en`, `es`, and `ru` layouts in compact headers, tabs, and settings rows for +15–35% text expansion.

- [ ] Complete
  - [x] Add `apps/web/src/locale.ts` (auto-detect `navigator.language`, persist in `localStorage`, update `<html lang>`, MobX observable live switch), wrap `apps/web/src/App.tsx` with `<LocaleProvider>`, and pass active locale on auth/account API requests in `apps/web/src/auth.ts` (and Desktop backend auth requests in `apps/desktop/src/main/backends/`).
  - [x] Add Language selector to `apps/web/src/profileSettings/ProfileSettings.tsx` (persisting locally and updating signed-in account `preferred_locale` for future transactional emails).
  - [x] Migrate all `apps/web/src/` pages (`App.tsx`, `EmailAuth.tsx`, `Signup.tsx`, `SocialAuth.tsx`, `InvitationAccept.tsx`, `AuthCard.tsx`, `administration/*.tsx`, `profileSettings/*.tsx`) and `apps/web/src/time.ts` onto `@clowdy/i18n` (`messages/web/{en,es,ru}.json`).
  - [ ] Verify `apps/web` build output fits `apps/daemon/src/backend/web.ts` (`MAX_FILES`, `MAX_BYTES`, allowed extensions with no `.json`), inspect `en`/`es`/`ru` UI for truncation/wrapping regressions across Desktop and Web, and update `CHANGELOG.md` / `README.md` per root `AGENTS.md` once merged.

**Read**

- `.briefback/app-i18n/research/surfaces-and-copy.md` — `apps/web` surfaces and `apps/daemon/src/backend/web.ts` static asset constraints
- `apps/web/src/App.tsx`, `apps/web/src/profileSettings/ProfileSettings.tsx`, `apps/web/src/time.ts` — Web root, profile settings, and date formatting

**Files**

- `apps/web/package.json` — add `@clowdy/i18n: workspace:*`
- `apps/web/src/locale.ts` — create: cannot live in `apps/desktop/src/renderer/locale.ts` because `apps/web` is browser-only without Electron/IPC
- `apps/web/src/App.tsx`, `auth.ts`, `EmailAuth.tsx`, `Signup.tsx`, `SocialAuth.tsx`, `InvitationAccept.tsx`, `AuthCard.tsx`, `time.ts`, `administration/**`, `profileSettings/**` — wrap in `<LocaleProvider>`, send locale header/preference, migrate UI strings to `@clowdy/i18n`
- `apps/desktop/src/main/backends/signIn.ts` (and related backend client helper if applicable) — forward active desktop locale on public-account/auth requests
- `packages/i18n/messages/web/{en,es,ru}.json` — populate `web` keys for `en`, `es`, and `ru`

**Done when:** `apps/web` switches cleanly across `en`, `es`, and `ru`, serves without errors through `apps/daemon/src/backend/web.ts` (no `.json` assets), desktop/web auth triggers emails in the active language, and integrated workspace checks pass with no unresolved layout truncation in Spanish or Russian.

**Verify:** `cd apps/daemon && bun test test/backend-web.test.ts --timeout 20000 && cd ../.. && bunx turbo run build lint typecheck test --concurrency=1`

**Commits:** `12820fe13` localizes the collaboration Web app, stores the browser language locally, saves the account email preference through the authenticated profile route, and forwards the Desktop locale on the supported auth requests. The external OAuth browser follows its local language preference.

**Web verification:** Web lint, typecheck, build, and 105 initial Web tests passed on macOS arm64. After review, 65 affected Web tests and 16 Desktop backend client tests passed. The final production Web build has 16 assets totaling 1,985,203 bytes with allowed extensions. An isolated Electron fixture served the build through the real daemon Web asset handler and exercised all three languages, 430 px and 1,100 px profile layouts, Spanish and Russian profile writes with canonical locale headers, and Russian restoration after reload. The fixture used a local stub account. Real email delivery, live external OAuth, the remaining Desktop rollout, and the combined verification remain open.

**Cross-app rerun:** The eight affected package typechecks, macOS thin shell build, and Web production build passed together at `f8cef63fb` with the follow-up renderer diff. The rebuilt Web output is 16 assets totaling 1,985,234 bytes, with allowed extensions and no JSON. The daemon Web asset handler passed all three focused tests. On the final diff, i18n, lib, and file-manager passed 8, 77, and 180 tests. Concurrent Turbo tests hit Web and component timeouts. The serialized rerun passed all 106 Web and 268 component tests. Packaged Windows acceptance and real transactional email delivery are unchecked.

**Integration status:** The localization preview and release notes are on `kachurun/app-i18n-research`. The workspace-wide gate belongs on `next` after integration. Interactive Windows, real transactional mail delivery, external OAuth and a live upgrade remain unverified.

## Editorial follow-up for `CLO-788`

The copy pass prioritizes broadly understood Spanish with the existing informal address and revises literal Russian in the same surfaces. Keep the established English control names, product terms, and technical Git vocabulary where they clarify the action. The high-impact fixes cover the server uninstall hint, the old email address in account alerts, multi-task deletion counts, and labels that misstated the action in Git, permissions, delegation, or sign-in.

**Verification:** On macOS arm64 at `ac325f5db` with the editorial diff, catalog compilation, key and placeholder parity for 3,764 messages per locale, scoped Biome, Desktop and Web typechecks, both app builds, 231 focused Desktop tests, 54 Web tests, and 24 account tests passed. The Desktop suite required a rerun of Settings after updating a test that hardcoded the old Spanish navigation label. An isolated Electron fixture verified live Spanish Settings and menu copy, fit of the Spanish commit label at 210 px, and Russian copy and locale persistence. The Web build contains 16 allowed assets totaling 1,987,159 bytes. Windows, exhaustive layout coverage, and real email delivery remain unverified.

**Settings copy follow-up:** Shortened visible actions and kept specific accessible names. Localized Appearance density, Git sign-in and tool status, worktree badges, and built-in provider settings, sign-in, quota, and terminal copy. Added daemon descriptors to the Settings-facing provider metadata while preserving existing English fallbacks. Older daemons without the advanced-settings descriptors can still return English.

**Settings verification:** At `174710646` with the Settings diff on macOS arm64, compilation and parameter parity passed for all six catalogs. The scoped Desktop run passed 624 tests, the daemon provider run passed 108, and a rerun after the final Desktop changes passed 138 tests across Providers, Browser Settings, and Space dialogs. Desktop, daemon, and protocol typechecks passed. The final isolated Electron candidate rendered all 18 Settings pages in each locale at 960 px and found no clipped text in the inspected controls. Live provider accounts and Windows were outside the fixture.
