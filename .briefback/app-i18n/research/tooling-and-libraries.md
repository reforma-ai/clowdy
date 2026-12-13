# Tooling and Libraries

## Summary

Clowdy runs on a very modern TypeScript/Vite/React/Bun toolchain (`typescript@^7` native preview, `vite@^8.3.0`, `react@^19.2.8`, `mobx@^7.0.3` with `babel-plugin-observing-components`, `bun@1.4.4`, `electron@45.2.1`, `@biomejs/biome@2.6.6`). Any i18n solution must work across **Vite 8** (renderer + `apps/web`), **Bun runtime / `Bun.build`** (`apps/daemon` + Electron main), **TypeScript 7** (`tsc --noEmit`), and **`packages/file-manager`** (DOM-free core + `biome.json` import allowlist). In addition, wrapping the React roots with React Aria's existing `I18nProvider` handles all built-in accessibility and widget strings for `en`, `es`, and `ru` with zero new runtime dependencies.

## Observed stack versions

From `package.json` files across the workspace:

- **Runtime & build:** `bun@1.4.4` (`packageManager`), `node >= 22.12`, `turbo@^2.7.3`, `vite@^8.3.0`, `electron@45.2.1`, `electron-builder@^26.18.0`.
- **TypeScript & lint:** `typescript@^7` (`@typescript/native` npm alias), `@biomejs/biome@2.6.6`.
- **UI & state:** `react@^19.2.8`, `react-dom@^19.2.8`, `mobx@^7.0.3`, `mobx-react-lite@^5.0.3`, `babel-plugin-observing-components@0.2.0` (via `vite-plugin-babel@^1.7.3`, `@babel/preset-typescript@^7.25.0`, `@babel/plugin-proposal-decorators@^7.25.0`), `@vitejs/plugin-react@^6.1.1`.
- **React Aria:** `react-aria@3.53.1` (`apps/desktop`) / `^3.48.0` (`packages/components`), `react-aria-components@1.22.1` (`apps/web`) / `^1.17.0` (`packages/components`).
- **Testing & validation:** `vitest@^5.0.1`, `happy-dom@21.0.4`, `zod@^4.6.7`.
- **Supply-chain / licensing gates:**
  - `bunfig.toml` sets `minimumReleaseAge = 259200` (3 days) for new package resolution.
  - Root `AGENTS.md` requires running `./clowdy licenses` to regenerate `THIRD-PARTY-LICENSES.md` when production dependencies of `apps/desktop`, `apps/daemon`, or `apps/web` change.

## React Aria built-in localization (`I18nProvider`)

- **Already installed:** Both `react-aria` and `react-aria-components` expose `I18nProvider`, `useLocale`, and `isRTL` (`react-aria-components/I18nProvider` re-exports from `react-aria/I18nProvider`).
- **Locale packs already on disk:** `node_modules/react-aria-components/i18n/` (648 KB) and `node_modules/react-aria/i18n/` (616 KB) include `en-US.mjs`, `es-ES.mjs`, and `ru-RU.mjs` covering React Aria's internal strings for `Select`, `Table`, `Toast`, `TagGroup`, `GridList`, `Menu`, `Autocomplete`, `Breadcrumbs`, `NumberField`, `DatePicker`, and `DragAndDrop`.
- **Important nuance observed in `ru-RU.mjs`:** React Aria's built-in `ru-RU` bundle uses `{one: ..., other: ...}` in several `@react-aria/toast` / `@react-aria/grid` pluralizers (which works via its `@internationalized/string` formatter, though worth verifying for edge counts).
- **Bundle pruning:** By default, React Aria bundles all 30+ locales (~616–648 KB uncompressed across `.mjs` files). Adobe provides `@react-aria/optimize-locales-plugin` (`optimizeLocales.vite({ locales: ['en-US', 'es-ES', 'ru-RU'] })`) to strip unused locales at Vite build time; compatibility with Vite `^8.3.0` (Rolldown) should be tested before adopting it.

## Evaluation of i18n approaches for Clowdy

### Selection criteria for this repository

1. **Russian (`ru`) plurals (`one/few/many/other`) & Spanish (`es`) gender/formatting:** Full CLDR `Intl.PluralRules` support and clean parameter interpolation.
2. **Cross-environment sharing:** Usable in Vite 8 React (`apps/desktop/src/renderer`, `apps/web`), React libraries (`@clowdy/components`, `@clowdy/file-manager/src/react`), DOM-free pure TypeScript (`@clowdy/file-manager/src/`, `@clowdy/lib/*`), Node/Electron main (`Bun.build` CJS bundle), and Bun (`apps/daemon`).
3. **Biome `biome.json` & OTA bundle compatibility:** Must respect `packages/file-manager` (`@clowdy/components`, `@clowdy/icons`, `@clowdy/lib` only) and `apps/daemon` (no root `@clowdy/lib`), and `apps/daemon/src/backend/web.ts` (no `.json` static MIME type unless added; assets should be JS modules/chunks or inline).
4. **TypeScript 7 + Vite 8 + Babel compatibility:** Must type-check cleanly under `@typescript/native` (`tsgo`) without slowing down IDE/typecheck on ~4,000+ keys, and must not break `vite-plugin-babel` (`observingComponentsPlugin`).
5. **Reactivity with MobX + React:** Components are wrapped in `observer()` automatically via `babel-plugin-observing-components`, so reading a MobX-observable locale or React Context triggers re-renders cleanly on live language switch.

### Candidate comparison (verified 2026-12-13)

| Approach | How it works | Plural rules (`ru`) & types | Vite 8 + Babel + TS7 + Bun/Main fit | Bundle / OTA / `biome.json` fit | Verdict |
| --- | --- | --- | --- | --- | --- |
| **1. Paraglide JS v2 (`@inlang/paraglide-js`)** | Compiler turns JSON/Inlang messages into tree-shakable ESM TypeScript/JS functions (`m.key({ count })`) via Vite plugin or CLI (`compile`). | Native `Intl.PluralRules` (`declarations` / `match` or `@inlang/plugin-icu1`). Strongest TS types (plain function signatures, zero deep template-literal type overhead for TS 7). | Vite plugin (`@inlang/paraglide-js/vite`) for renderer/web; CLI (`compile`) outputs plain JS+`.d.ts` files that Bun daemon, `Bun.build` Electron main, and DOM-free `file-manager` can import directly with zero React dependency. | Smallest runtime (~tiny runtime, dead-code eliminated per app). Generated modules can live in `@clowdy/lib/i18n` (allowed by `file-manager` and `daemon` subpath rules) or per-app. **Caveat:** `setLocale()` defaults to page reload unless `{ reload: false }` is paired with a React/MobX signal; generated `.js` files may trigger Biome lint/format unless excluded in `biome.json`. | **Strongest fit for multi-runtime monorepo + TS 7** |
| **2. Lingui (`@lingui/core`, `@lingui/react`, `@lingui/vite-plugin`, `@lingui/cli`)** | Extract-based ICU MessageFormat (`t\`...\``, `<Trans>`, `msg`) compiled from `.po` catalogs. | Full ICU MessageFormat (`{count, plural, one {...} few {...} many {...} other {...}}`). Good TS types on macro inputs, though message IDs are string-hash/source-based rather than typed key functions. | v6+ `@lingui/vite-plugin` has `macroTransform: true` (Rust/SWC-based `@lingui/native-tools`) avoiding Babel macro conflicts with `vite-plugin-babel`. **Friction:** Electron main (`Bun.build`) and `apps/daemon` (`bun`) do NOT run Vite, so macros in `main/` or `daemon/` or `file-manager` core would still need a separate build/Babel/SWC step or avoid macros (`i18n._(msg(...))`). Also uses `.po` files and requires running `lingui extract`/`compile` across packages. | Compiled catalogs are `.mjs`/`.js` modules (works with `backend/web.ts`). Requires adding `@lingui/*` runtime/macro packages and updating `THIRD-PARTY-LICENSES.md`. | **Good for React UI if `.po` translator workflow is desired, higher friction in `Bun.build` / daemon** |
| **3. i18next + react-i18next (`i18next` v27, `react-i18next` v18)** | Runtime dictionary lookup (`t('ns:key')` or v27 Selector API `t($ => $.a.b)`) over JSON resources. | Built-in `Intl.PluralRules` suffix resolution (`key_one`, `key_few`, `key_many`, `key_other`). TypeScript support via `CustomTypeOptions` + `i18next-cli` or Selector API. | Works everywhere (Vite, Bun, Electron main) with zero compiler plugins. **Risk:** Large flat/nested JSON key types (`CustomTypeOptions`) have historically strained TypeScript type-checkers (though Selector API mitigates this, untested on TS 7 `tsgo`). Larger runtime footprint + lazy-loading HTTP backend would fail `backend/web.ts` unless `.json` is added to `TYPES` or resources are imported as JS. | Heaviest runtime (~15–20 KB+ min+gz across `i18next` + `react-i18next`). Works cleanly with `biome.json` if wrapped in `@clowdy/lib/i18n`. | **Viable fallback, heavier runtime and weaker compile-time dead-code elimination** |
| **4. Minimal internal typed catalog (`@clowdy/lib/i18n` + React Context / MobX)** | Plain TypeScript locale dictionaries (e.g., `en.ts` as canonical typed interface/functions, `es.ts`/`ru.ts` checked by `satisfies`, `Intl.PluralRules` helper for plurals, MobX/React context for reactive switch). | Full TypeScript enforcement (`satisfies Messages` guarantees no missing keys and exact parameter types under TS 7 with zero compiler magic). Russian plurals handled via a small `selectPlural(locale, count, { one, few, many, other })` helper over `Intl.PluralRules`. | 100% compatible with Vite 8, `vite-plugin-babel`, TypeScript 7 (`tsgo`), Bun 1.4, `Bun.build` CJS, `biome.json` (`@clowdy/lib/<subpath>`), and DOM-free `packages/file-manager` core. | Zero third-party dependencies, zero license/3-day `minimumReleaseAge` issues, zero `.json` asset-serving issues (`backend/web.ts`), native Vite chunk splitting for dynamic `import('./locales/ru')`. **Tradeoff:** No built-in `.po`/XLIFF extraction CLI for external translators unless built or mapped to JSON later; `<Trans>`-style rich JSX interpolation requires a tiny component helper. | **Strongest zero-dependency / lowest-tooling-risk option** |
| **5. `typesafe-i18n` / `Intlayer`** | `typesafe-i18n`: generator-based TS i18n; `Intlayer`: `.content.ts` per-component files + Vite plugin. | Both support TS types and plurals. | `typesafe-i18n` moved to community maintenance and lags behind Paraglide/Lingui in Vite 8/Rolldown tooling; `Intlayer` introduces a heavy `.content.ts` + CMS paradigm mismatch for a non-SSR Electron/Bun app. | Unnecessary paradigm shift / maintenance risk. | **Not recommended** |

### Key architectural notes across options

- **MobX + React live switching:** Because `apps/desktop` and `apps/web` transform TSX components with `babel-plugin-observing-components` (`vite.config.ts`), any component reading a MobX-observable `locale` store (or React Context) re-renders automatically when the locale changes, without requiring a full page reload.
- **`packages/file-manager` & `packages/components` decoupling:**
  - `@clowdy/components` and `@clowdy/file-manager` can either import a shared pure i18n subpath from `@clowdy/lib/<subpath>` (permitted by `biome.json` for both packages, provided the core subpath stays free of React/DOM globals) OR accept localized strings/formatters via props/context from the host app.
- **Lazy loading locales in OTA / `apps/web`:**
  - Bundling `en` statically and code-splitting `es` and `ru` via dynamic `import()` produces hashed `.js` chunks in Vite's `assets/`, which works natively under `app://clowdy` (`protocol.ts` hash-verified manifest), `apps/web` (`backend/web.ts` `.js` allowlist + strict CSP), and OTA tarballs (`bundle.ts`).

## Sources (verified 2026-12-13)

- Local project configuration: `package.json`, `apps/desktop/package.json`, `apps/web/package.json`, `apps/daemon/package.json`, `packages/components/package.json`, `packages/file-manager/package.json`, `biome.json`, `bunfig.toml`, `apps/desktop/vite.config.ts`, `apps/web/vite.config.ts`.
- Local React Aria packages: `node_modules/react-aria-components/i18n/ru-RU.mjs`, `node_modules/react-aria-components/dist/exports/I18nProvider.js`.
- Web search (2026-12-13) on current ecosystem releases and Vite 8 / Rolldown / TS support:
  - Lingui v6 (`@lingui/core` ~6.12.0, `@lingui/vite-plugin` ~6.12.0 with `macroTransform: true` via `@lingui/native-tools` for Vite/Rolldown).
  - Inlang Paraglide JS v2 (`@inlang/paraglide-js` bundled Vite plugin `@inlang/paraglide-js/vite`, CLI `compile`, `Intl.PluralRules` declarations/variants and `@inlang/plugin-icu1`).
  - i18next v27 / react-i18next v18 (`useSyncExternalStore`, Selector API `t($ => $.a.b)`, `strictInterpolationChecks`, `i18next-cli`).
  - React Aria `@react-aria/optimize-locales-plugin` for pruning unused locales from React Aria bundles.
