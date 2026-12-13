# Fonts, Formatting, and Settings

## Summary

Clowdy's bundled `Onest` font already ships Cyrillic and Latin Extended WOFF2 subsets covering standard Russian and Spanish characters, while code surfaces rely on `Menlo, ui-monospace, monospace` (requiring attention on Windows where `Menlo` is absent). By contrast, date/time, list, number, and plural formatting across the codebase frequently hardcodes `'en-US'`, `'en-GB'`, or `'en'` and uses English-only singular/plural conditionals (`count === 1`). Settings and preferences are split across renderer `localStorage`, daemon SQLite (`app_settings`), backend `scoped_settings`, and Electron main's `<userData>` JSON files, with no shared locale preference today.

## Bundled fonts and character coverage

### 1. Primary UI font: `Onest` (`packages/styles/src/fonts.css`)

`packages/styles/src/tokens/styles/typography.css` sets `font-family: 'Onest', sans-serif;` on all heading and body typography rulesets (`heading-1`..`heading-6`, `text-xl`..`text-xs`). `packages/styles/src/fonts.css` defines four `@font-face` blocks (`font-weight: 100 900`, `font-display: swap`) backed by four variable WOFF2 files in `packages/styles/src/assets/fonts/Onest/` (total 64 KB across the four `.woff2` files, OFL licensed):

- `Onest-Cyrillic.woff2` (14 KB): `unicode-range: U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116;`
  - Covers the full standard Russian alphabet (`А–Я`, `а–я`, `Ё`/`ё` at `U+0401`/`U+0451`, `Й`/`й`), combining acute accent (`U+0301`), numero sign `№` (`U+2116`), plus Ukrainian/Belarusian extensions (`Ґ`/`ґ`, etc.).
- `Onest-CyrillicExt.woff2` (2.2 KB): `unicode-range: U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F;`
- `Onest-Latin.woff2` (32 KB): `unicode-range: U+0000-005F, U+0061-00FF, ... U+2000-206F, U+20AC, ...;`
  - Note: `U+0060` (literal backtick) is deliberately excluded because Onest's grave accent has zero advance.
  - `U+0061-00FF` (Latin-1 Supplement) includes all Spanish accented vowels and punctuation: `á é í ó ú ü ñ`, `Á É Í Ó Ú Ü Ñ` (`U+00C1`–`U+00FC`), `¿` (`U+00BF`), `¡` (`U+00A1`), `«` (`U+00AB`), `»` (`U+00BB`), and `€` (`U+20AC`).
- `Onest-LatinExt.woff2` (16 KB): `unicode-range: U+0100-02BA, ...`

Both `apps/desktop` and `apps/web` import `@clowdy/styles`, so both receive all four `Onest` WOFF2 files automatically.

### 2. Other font surfaces

- **Monospace / code (`typography.css`, `CodeEditor.module.css`, `DiffView.module.css`, `MarkdownEditor.module.css`, `RichInput.module.css`, `markdown.css`):**
  - Uses `'Menlo', monospace` or `'Menlo', ui-monospace, monospace` (and `TerminalView.ts` reads computed font or `'monospace'`).
  - On macOS, `Menlo` includes Cyrillic and Latin-1 glyphs. On Windows, `Menlo` is not preinstalled, so rendering falls back to `ui-monospace` / `monospace` (typically Consolas or Cascadia/Courier New, which support Cyrillic and Spanish).
- **Electron main inline HTML & backend emails:**
  - `apps/desktop/src/main/bootWindow.ts` and `browser/browserCapture.ts` use `system-ui, sans-serif`.
  - `apps/desktop/src/main/backends/signIn.ts` (`LOOPBACK_ERROR_HTML`) uses `-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`.
  - `apps/daemon/src/backend/mailLetter.ts` uses `Onest,'Segoe UI',Helvetica,Arial,sans-serif` (email clients without Onest fall back to Segoe UI / Helvetica / Arial, all of which support Cyrillic and Spanish).
- **Menu bar tray sprites (`apps/desktop/src/main/nativeActivitySprites.ts`):**
  - Pre-baked 8-bit alpha masks generated from `Onest-Latin.woff2` (`600` weight at `13pt`) contain only `0–9`, `+`, `markC`, `markDiamond`, and `pen` — language-independent.

## Current `Intl`, date/time, number, and plural formatting

### Hardcoded English locales and `Intl` usage

| Location | Current behavior | Impact for `es` / `ru` |
| --- | --- | --- |
| `apps/desktop/src/renderer/shared/time.ts` | `Intl.DateTimeFormat('en-GB', ...)` for `clock` (`h23`), `sameYearDay`, `otherYearDay`, `fullStamp`; `formatRemaining` / `formatElapsed` hardcode `'now'`, `'m'`, `'h'`, `'d'`, `'w'`, `'mo'`, `'y'`; `describeRemaining` uses `plural(count, 'minute'|'hour'|'day')` and `'less than a minute'` | Month/weekday names stay English; `formatRemaining`/`formatElapsed` unit suffixes (`d`, `mo`, `y`) are English; `describeRemaining` breaks Russian plurals |
| `apps/desktop/src/renderer/features/tasks/taskView.ts` | `Intl.RelativeTimeFormat('en', { numeric: 'auto' })`, `Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' })`, and hardcoded `'just now'` in `formatAgo` | Relative time (`2 minutes ago`, `yesterday`) and short dates stay English |
| `apps/desktop/src/renderer/features/settings/DelegationPage.tsx` | `new Intl.ListFormat('en', { type: 'conjunction' })` | Conjunction (`and`) stays English instead of `y` (`es`) / `и` (`ru`) |
| `apps/desktop/src/renderer/features/settings/skills/skillView.ts` | `${tokens.toLocaleString('en-US')} tokens` | Number separator and `tokens` unit stay English |
| `packages/lib/src/date.ts` | `formatChatDayLabel` hardcodes `'Today'`, `'Yesterday'`, `.toLocaleDateString('en-US', ...)`; `formatRelativeDate` hardcodes `'Just now'`, `m ago`, `h ago`, `d ago`, `.toLocaleDateString('en-US', ...)`; `formatDateWithMask` accepts an optional `locale` parameter | Any callers get English day/month names and relative strings |
| `apps/daemon/src/runs/limits.ts` | `formatMoment` uses `new Intl.DateTimeFormat('en-GB', ...)` | Quota reset timestamps generated in daemon stay English (`en-GB`) |
| `apps/desktop/src/renderer/stream/clowdyActivity/details.ts` | `new Date(...).toLocaleString()` (runtime default locale) | Follows OS/Chromium locale rather than an in-app language choice |
| `apps/desktop/src/renderer/features/tasks/ArchiveView.tsx` | `new Date(batch.archivedAt).toLocaleDateString(undefined, ...)` prefixed with `'Archived '` | Follows OS locale for date while prefix is English (`Archived ...`), causing mixed-language dates if app locale differs from OS |
| `apps/web/src/time.ts` | `new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })` | Follows browser locale rather than an explicit user language setting |
| `apps/desktop/src/renderer/stream/StreamView.tsx` | `${minutes.toLocaleString()}m` | Uses OS locale for digits + English `'m'` |
| `packages/file-manager/src/tree/FileTree.ts` & `apps/daemon/src/docs/tree.ts` | `new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })` | Uses runtime default locale for file sorting |
| `packages/components/src/Input/Input.tsx` | `NumberInput` passes `Intl.NumberFormatOptions` to React Aria `useNumberField`, which formats according to React Aria's `I18nProvider` locale | Automatically localized once `I18nProvider` is mounted |

### Manual English pluralization

`rg` found ~25+ places implementing English-only `count === 1` branching (not an exhaustive count):

- `packages/lib/src/string.ts`: `plural(count, singular, pluralForm)` (`count === 1 ? singular : pluralForm`).
- `apps/desktop/src/renderer/features/settings/projects/projectView.ts`: `plural = (count, one) => `${count} ${count === 1 ? one : `${one}s`}`` (appends `'s'` directly).
- `apps/desktop/src/renderer/stream/toolGroups.ts`: `tally` formatters (`edited ${plural(tally.files.size, 'file', 'files')}`, `opened ${count} pages`, `clicked ${count} times`, etc.).
- `apps/desktop/src/renderer/stream/ViewedImages.tsx`, `features/changes/gitSummary.ts`, `changesStage.ts`, `changesActions.ts`, `features/worktrees/worktreeActions.ts`, `features/browser/AnnotationComposerCard.tsx`, `features/agents/mainBranch.ts`, `features/chats/ComposerQueue.tsx`.
- `apps/daemon/src/runs/service.ts` (`run was` / `runs were`), `runs/workflow-tools.ts`, `domain/tasks.ts` (`level` / `levels`), `apps/desktop/src/main/remote/sweep.ts` (`tunnel` / `tunnels`).

Russian requires 4 cardinal forms (`one`: 1, 21, 31…; `few`: 2–4, 22–24…; `many`: 0, 5–20, 25–30…; `other`: decimals) via `Intl.PluralRules('ru')`, and in phrases like `N runs were interrupted` or `edited N files`, Russian also needs different verb/gender forms per plural category or phrasing that avoids gender mismatch.

## How settings and preferences are stored and synced

There is no single settings store across all layers; each layer persists its own preferences:

1. **Desktop renderer (`localStorage` via `apps/desktop/src/renderer/stores/storage.ts`):**
   - Visual/client-local preferences are MobX-observable wrappers around `localStorage` keys prefixed with `clowdy:`:
     - `clowdy:theme` (`theme.ts`) — `'light' | 'dark' | 'system'`, which also notifies Electron main via `window.desktop?.setThemeSource(next)` so `nativeTheme.themeSource` and Windows caption colors update immediately.
     - `clowdy:selected-project` (`RootStore.ts`), `clowdy:ui:global` / `clowdy:ui:<projectId>` (`UiStore.ts`), `clowdy:side-panel:global` (`UiStore.ts`), `clowdy:browser:enabled` (`BrowserSettingsStore.ts`, cached mirror of daemon setting).
     - `clowdy:notifications-*` & `clowdy:activity-placement` (`NotificationPreferences`), `clowdy:new-chat-*` (`NewChatDefaults`), plus sidebar widths and chat list / composer / mascot preferences.
2. **Electron main (`<userData>/...` JSON files & OS state):**
   - `apps/desktop/src/main/index.ts` stores `<userData>/browser-session.enc`, `<userData>/remote/environments.json`, `<userData>/backends/connections.json`, `<userData>/speech/`, etc.
   - Main does **not** have direct access to renderer `localStorage` unless synced over IPC (the way `theme.ts` pushes `setThemeSource` to `ipc.ts`).
   - Main can query `app.getLocale()` / `app.getPreferredSystemLanguages()` synchronously at startup before creating the window/menu/bootWindow.
3. **Daemon (`app_settings` table in SQLite, `apps/daemon/src/db/appSettings.ts`):**
   - Key-value table `CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)` storing machine-local daemon settings (`browserEnabled`, `browserSiteAccess`, `pullRequestAttribution`, `worktreeStart`, `branchPrefix`, `delegation`, `archiveRetention`, `workflowMaxConcurrentAgents`, GitHub/GitLab modes/hosts).
   - Exposed via HTTP routes in `apps/daemon/src/http/routes.ts` and `HttpTransport` in the renderer.
4. **Collaboration backend & `apps/web`:**
   - `apps/web/src/profileSettings/appearance.ts` stores `clowdy-appearance` in browser `localStorage` (note the hyphen vs. desktop's `clowdy:theme` colon).
   - `apps/daemon/src/backend/store.ts` has `scoped_settings (scope, subjectId, value, revision)` with REST routes `GET`/`PUT /v1/settings/user`, `/v1/teams/:team/settings`, `/v1/spaces/:space/settings`, and `/v1/spaces/:space/settings/resolved` (`packages/protocol/src/backendSettings.ts`), validated strictly by `backendSettingsSchema` (`z.object({...}).strict()`). Note `BackendSettings` currently covers `branchPrefix`, `pullRequestAttribution`, `delegation`, `archiveRetention` — no `locale` field yet, and user emails are sent by the backend (`publicAccounts.ts`).

### Cross-process implications for a locale setting

- **If locale lives in renderer `localStorage` + IPC to Electron main** (mirroring `clowdy:theme` -> `setThemeSource`):
  - Works offline and before daemon connects (`Cannot reach the daemon` screen, `bootWindow`, first launch).
  - Requires pushing/saving a main-readable preference file (e.g. `<userData>/preferences.json`) if `bootWindow`, early `createAppMenu`, or `showDaemonError` at startup need the user's chosen language before the renderer loads.
- **If daemon/backend also emit localized copy or emails:**
  - Daemon API requests and backend auth/profile endpoints would need either an `Accept-Language` header / persisted user preference (e.g. `app_settings` + `BackendSettings` or `users` table for email language), **or** the daemon/protocol should return structured error codes / message keys so clients translate locally.
