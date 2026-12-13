# App Internationalization (i18n) — Research Index

## Question and scope

- **Question:** How can we internationalize (i18n) the Clowdy app, for example adding Spanish (`es`) and Russian (`ru`)?
- **Scope:** Research only across `apps/desktop` (Electron main, preload, shared, renderer), `apps/web`, `apps/daemon`, `packages/components`, `packages/file-manager`, `packages/protocol`, `packages/styles`, `packages/lib`, and `packages/constants`. No code changes, no planning.
- **Tracker task:** CLO-788 tracks implementation.

## Summary

Clowdy currently has English-only copy across roughly 950+ source files, with no i18n framework or `I18nProvider` wired up. The visual foundation is already ready for Spanish and Russian: `packages/styles` bundles the variable `Onest` font across `Latin`, `LatinExt`, `Cyrillic`, and `CyrillicExt` WOFF2 ranges, and `hotkeys/registry.ts` already maps physical keys on non-Latin (Cyrillic) keyboard layouts.

The main architectural challenges are:

1. **Five distinct text-producing layers:** Electron main (bundled into the non-OTA shell via `Bun.build`), Desktop renderer (Vite 8 + MobX + React 19, shipped in OTA bundles), `apps/web` (Vite 8 + React 19, served statically by `apps/daemon/src/backend/web.ts` under strict CSP and a `.json`-less asset allowlist), `apps/daemon` (Bun HTTP/WS/SQLite server emitting English `detail`, `label`, `description`, `DEFAULT_CHAT_TITLE`, `BLOCKED_LABEL`, `DEFAULT_STATUSES`, and email templates), and shared UI packages (`@clowdy/components`, `@clowdy/file-manager`) constrained by strict `biome.json` import boundaries.
2. **Hardcoded English formatting and binary pluralization:** Multiple `Intl.DateTimeFormat`, `Intl.RelativeTimeFormat`, `Intl.ListFormat`, and `toLocaleString` calls hardcode `'en-US'`, `'en-GB'`, or `'en'`, while ~25+ helpers manually build plurals with `count === 1 ? singular : plural` (or `${word}s`), which breaks Russian's 4-category plural system (`one`, `few`, `many`, `other`) and grammatical agreement.
3. **Preference storage & OTA split:** UI preferences live in renderer `localStorage` (`clowdy:*`), daemon SQLite (`app_settings`), and backend `scoped_settings`; Electron main does not read renderer `localStorage`, and shell UI (`apps/desktop/src/main/*`) updates only via full shell releases rather than OTA bundles.
4. **Bleeding-edge toolchain:** TypeScript 7 (`typescript@^7` / `@typescript/native`), Vite `^8.3.0`, React `^19.2.8`, MobX `^7.0.3` with `babel-plugin-observing-components`, Bun `1.4.4`, and React Aria (`react-aria` `3.53.1`, `react-aria-components` `1.22.1`) require careful evaluation of compiler plugins, type-checker performance, and bundle/runtime sharing across Vite, `Bun.build`, and Bun runtime.

## Topic pages

- [Surfaces and copy](surfaces-and-copy.md) — Inventory of user-facing text surfaces, rough string volume per package, daemon-authored strings, React Aria built-in labels, `biome.json` import boundaries, and OTA bundle vs. shell constraints.
- [Fonts, formatting, and settings](fonts-formatting-and-settings.md) — Bundled `Onest` Cyrillic/Spanish glyph coverage, `Menlo`/monospace fallbacks, hardcoded `Intl` locales and English pluralization helpers, and how settings/preferences are stored and synced across Electron main, renderer, daemon, and web.
- [Tooling and libraries](tooling-and-libraries.md) — Current stack versions from `package.json`, evaluation of i18n libraries (Paraglide JS, Lingui, i18next, lightweight typed `Intl` catalog) plus React Aria `I18nProvider` / `@react-aria/optimize-locales-plugin`, and fit against Vite 8, TS 7, Bun, and Electron.

## Key files and modules

- `apps/desktop/src/renderer/App.tsx`, `apps/desktop/src/renderer/main.tsx` — Desktop renderer entrypoints (currently no `I18nProvider`).
- `apps/desktop/src/main/menu.ts`, `nativeActivity.ts`, `appUpdates.ts`, `updater.ts`, `bootWindow.ts`, `daemonDialog.ts`, `browser/browser.ts`, `browser/browserPermissions.ts`, `browser/browserDevices.ts`, `browser/browserCapture.ts` — Electron main native menus, tray, dialogs, and boot UI (shell-bound, outside OTA).
- `apps/web/src/App.tsx`, `apps/web/src/main.tsx`, `apps/daemon/src/backend/web.ts` — Collaboration web app and its static file server/CSP.
- `apps/daemon/src/backend/mailLetter.ts`, `apps/daemon/src/backend/publicAccounts.ts` — Transactional emails sent by the backend.
- `apps/daemon/src/providers/*.ts`, `apps/daemon/src/engine/acp/catalog.ts`, `apps/daemon/src/domain/projects.ts`, `apps/daemon/src/domain/chats.ts` — Daemon-generated UI text (`detail`, settings, `DEFAULT_STATUSES`, `BLOCKED_LABEL`, `DEFAULT_CHAT_TITLE`).
- `packages/protocol/src/agents.ts`, `commands.ts`, `docSources.ts`, `domain.ts` — Shared protocol contracts carrying UI labels (`PERMISSION_PRESET_NAMES`, `DEFAULT_DELEGATION_ROLES`, `DOC_SOURCES`, `STOPPED_TOOL`).
- `packages/styles/src/fonts.css`, `packages/styles/src/tokens/styles/typography.css` — Bundled `Onest` (`Cyrillic`, `CyrillicExt`, `Latin`, `LatinExt`) and `Menlo` declarations.
- `apps/desktop/src/renderer/shared/time.ts`, `apps/desktop/src/renderer/features/tasks/taskView.ts`, `apps/desktop/src/renderer/features/settings/DelegationPage.tsx`, `packages/lib/src/date.ts`, `packages/lib/src/string.ts`, `apps/daemon/src/runs/limits.ts`, `apps/web/src/time.ts` — Existing formatting and pluralization code.
- `biome.json`, `apps/desktop/scripts/bundle.ts`, `apps/desktop/scripts/main-bundle.ts` — Import boundaries and OTA vs. shell build rules.

## Open design questions for Grill

1. **Scope of initial localization:** Should v1 localize only `apps/desktop` (renderer + main), or also `apps/web` and backend transactional emails (`apps/daemon/src/backend/`)? Are `apps/daemon` HTTP/CLI error strings and provider `detail` messages in scope (via error codes / message keys) or left in English as fallback diagnostics?
2. **Locale selection & persistence model:** Should language default to OS/browser locale (`app.getLocale()` / `navigator.language`) with an override in Settings > Appearance (or a new General setting), and where should it live (`localStorage` + IPC/file for Electron main, `app_settings` in daemon SQLite, and/or backend `BackendSettings` user scope)? Should changing language apply live (React state / MobX) or allow restart for Electron main menus/tray?
3. **Domain terms & persisted names:** How should product concepts and seeded database names behave across languages?
   - `DEFAULT_STATUSES` (`To do`, `In progress`, `Review`, `Done`, `Canceled`) and `BLOCKED_LABEL` (`Blocked`, currently matched case-insensitively by literal English name `'Blocked'` in `packages/protocol/src/domain.ts`)
   - `DEFAULT_CHAT_TITLE` (`'New chat'`, matched by literal string equality in `apps/daemon/src/runs/messages.ts` and `fork.ts`)
   - Brand/product terms (`Spaces`, `Worktrees`, `Autopilot`, `Steer`/`Queue`, `Briefback`, `Clowdy Cloud`) and whether `packages/system-skills` descriptions shown in Settings > Skills remain English or get UI translations.
4. **Copy rules & punctuation policy:** Root `AGENTS.md` requires no trailing period on single-sentence UI copy and natural phrases without decorative middle dots. Should localized Spanish and Russian copy enforce the same punctuation rule, and how will Spanish inverted punctuation (`¿...?`, `¡...!`) be handled?
5. **Library vs. lightweight internal solution:** Choose between a compile-time library (`@inlang/paraglide-js` or `@lingui/*`), runtime (`i18next`), or a minimal custom typed catalog built on `Intl.PluralRules` / `Intl.DateTimeFormat` — weighing TypeScript 7 (`@typescript/native`), Vite 8, `Bun.build`, `packages/file-manager` import rules in `biome.json`, and `THIRD-PARTY-LICENSES.md` / `minimumReleaseAge`.

## Material assumptions and coverage limits

- **Missing `spec.md`:** Root `AGENTS.md` references `spec.md`, which does not exist in this worktree; only `DESIGN.md`, `AGENTS.md` files, and source files were inspected.
- **Font binary inspection:** `fontTools` was not installed in Python (`No module named 'fontTools'`), so `Onest` glyph coverage was inferred from the declared `unicode-range` blocks and file sizes in `packages/styles/src/fonts.css` rather than parsing the `.woff2` `cmap` tables directly.
- **String volume counts:** File and string counts in `surfaces-and-copy.md` come from a static regex scan of non-test `.ts`/`.tsx` files (JSX text nodes and capitalized string literals) and are rough magnitude indicators, not an exact count of localizable messages.
- **Runtime / build verification:** No `bun install`, `typecheck`, `vite build`, or `vitest` commands were executed; library compatibility with TypeScript 7 (`@typescript/native`) and Vite `^8.3.0` is assessed from `package.json`/`tsconfig.json` inspection and web search documentation as of 2026-12-13, not experimentally tested.
- **Electron main / Linux / Windows:** Not every string inside all 123 main-process files was enumerated; representative menus, dialogs, notifications, tray, browser permission/device prompts, and boot pages were read.
