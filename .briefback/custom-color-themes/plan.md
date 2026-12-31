# Custom Color Schemes Plan

Feature task: `CLO-1284`
Checkout: `/root/Clowdy/projects/clowdy` (branch `next`)

## Settled Decisions

- **Controls (Linear model):** Three parameters per mode: **Base** (surface/chrome hex), **Accent** (primary/focus hex), and **Contrast** (0–100 slider, default 40), plus curated Light and Dark starter presets and a **Reset** action.
- **Light & Dark pairing (Linear model):** Independent color scheme settings for Light and Dark modes, stored together under `clowdy:color-scheme` in `localStorage` (device-local like `clowdy:theme`, synced across windows via `storage` events).
- **Default preservation:** When a mode uses the `default` preset (Clowdy's Warm Workshop), zero CSS overrides are emitted for that mode so hand-crafted tokens stay untouched.
- **Scoped token overrides:** Custom palettes inject `<style id="clowdy-color-scheme">` inside `@layer tokens` using `:root[data-color-scheme], [data-color-scheme] [data-theme='light']` and `.dark[data-color-scheme], [data-color-scheme] [data-theme='dark']` so specificity `(0,2,0)` beats `theme.css`'s `(0,1,0)` deterministically while preserving `ThemePreview` dual light/dark previews and component layers.
- **Perceptual palette math:** Pure OKLCH sRGB <-> Oklab <-> OKLCH engine with binary-search chroma gamut clamping, contrast-safe `--color-primary-content` (WCAG contrast against white vs dark ink), and WCAG AA (4.5:1) readable `--color-primary-text` / `--color-primary-muted-content`.
- **Copy / Paste theme string:** Linear-style compact format `#base,#accent,contrast` (e.g. `#f8f7f5,#d97348,40`), with lenient import supporting 3-part strings, 2-part `#base,#accent`, legacy Linear 6-hex `linear.style` strings (`hex[0]` base, `hex[4]` accent), and JSON objects. Pasting auto-targets Light or Dark by base OKLCH lightness when unambiguous.
- **Settings UI:** Inside `Settings -> Appearance` in the Theme card right below Light / Dark / System cards. Includes Light/Dark mode tabs (synced to the active mode by default), curated preset swatches, inline Base & Accent squircle swatch buttons with popover 2D color picker + hex inputs, Contrast slider, Copy, Paste, and Reset.

## Stages

### Stage 1: OKLCH color scheme engine, presets, theme string codec, and runtime application (`CLO-1285`)
- Owned files:
  - `packages/app/src/colorMath.ts`
  - `packages/app/src/colorMath.test.ts`
  - `packages/app/src/colorScheme.ts`
  - `packages/app/src/colorScheme.test.ts`
  - `packages/app/src/theme.ts`
  - `packages/app/src/theme.test.ts`
- Checks: `bun run test src/colorMath.test.ts src/colorScheme.test.ts src/theme.test.ts` in `packages/app`.

### Stage 2: Linear-style color scheme picker UI in Appearance settings and i18n (`CLO-1287`, depends on `CLO-1285`)
- Owned files:
  - `packages/app/src/features/settings/ColorPickerPopover.tsx`
  - `packages/app/src/features/settings/ColorPickerPopover.module.css`
  - `packages/app/src/features/settings/ColorSchemeControls.tsx`
  - `packages/app/src/features/settings/ColorSchemeControls.module.css`
  - `packages/app/src/features/settings/AppearancePage.tsx`
  - `packages/app/src/features/settings/AppearancePage.test.tsx`
  - `packages/i18n/messages/desktop/{en,es,ru}.json` (plus `bun run build` in `packages/i18n`)
- Checks: `bun run build` in `packages/i18n`, `bun run test src/features/settings/AppearancePage.test.tsx` in `packages/app`.

### Stage 3: Theme-reactive consumers, visual inspection, independent review, and delivery (`CLO-1286`, depends on `CLO-1287`)
- Owned files:
  - `packages/app/src/features/native-activity/ActivityPopover.tsx`
  - `packages/app/src/shared/NativeSurface.tsx`
  - `packages/app/src/features/sideChats/useNativeAskOverlay.ts`
  - `packages/components/src/MermaidDiagram/MermaidDiagram.tsx`
  - `packages/app/src/stream/ComposerSurface.module.css`
  - `CHANGELOG.md` (if warranted)
- Checks:
  - Visual inspection in hidden Electron window (`ui-screenshot-check`) across light, dark, custom presets, popover color picker, and narrow/wide layouts, measuring alignment and gaps.
  - Independent code review (`review` thread) on the complete diff.
  - Focused tests, `bun run lint`, and `bun run typecheck` on affected packages.
  - Commit own paths on `next` (with `Co-Authored-By: Clowdy <noreply@clowdy.app>`) and push `origin next`.
