# Stage 1: native menu bar

Task: CLO-433. Base revision: 09f0e695e. Tested with uncommitted desktop changes in the dedicated 36KY2BV6 worktree on 2026-12-09. No commits; parent owns review and commit. The pre-existing bun.lock change was left alone. Main checkout and Live Activities were not changed.

## Implementation

- `shared/nativeActivity.ts` defines a versioned, validated snapshot and navigation target. The parser copies known fields, bounds strings/groups/entries/depth, checks safe nonnegative counts and rejects targets crossing group boundaries.
- `renderer/features/native-activity/nativeActivity.ts` publishes ActivityStore counts and grouped entries, including local drafts and seen marks. Navigation rechecks current entries before selecting a chat, run or new draft. Server-derived counters clear on disconnect; local drafts remain available.
- Preload exposes the optional macOS bridge. Main accepts only the owning app window's trusted main frame. Older shells retain existing behavior.
- `main/nativeActivity.ts` owns the template Clowdy icon, compact labelled counters, native Space submenus, Open and Quit actions. Zero counters disappear and idle keeps the icon.
- Independent menu bar preference defaults off. Existing header placement and notification delivery preferences remain independent.
- Closing while enabled hides and retains the renderer with background throttling disabled. Dock activation and second launch reveal it. Reload/crash invalidate native state; explicit quit disposes the tray. A crashed renderer is not automatically reloaded.

## Checks

- Built generated icons after the initial baseline could not resolve icon packages. Baseline then passed 41 tests.
- `bun run --cwd apps/desktop test src/shared/nativeActivity.test.ts src/renderer/stores/ActivityStore.test.ts src/renderer/features/notifications/notificationPreferences.test.ts src/renderer/shell/ActivityStatus.test.tsx`: exit 0, 48 tests.
- `bun run --cwd apps/desktop typecheck`: exit 0, source and scripts.
- Scoped `bunx biome check` over all 12 changed desktop source/test files: exit 0. `git diff --check` passed.
- Independent review traced settings, publisher, preload, IPC authority, native actions and close/quit wiring. Fixed minimized Dock activation and cached the computed space list.
- Isolated Electron 45 native candidate loaded the production NativeActivity controller using a separate /tmp profile. Real Tray/menu creation, light/dark theme changes, counter titles, native menu callback navigation, hidden-window updates, unavailable reset, idle icon retention, disable and dispose passed, exit 0. Harness: `/tmp/clowdy-native-candidate.ts` and bundled `.cjs`.
- Isolated renderer fixture at port 5397 returned working=7, attention=1, one Space; disconnect removed server counters. A navigation screenshot check exited 1 with `ioInfo is not a function` from the rendered page after navigation, so complete renderer navigation is not accepted by this run. Unit navigation passed. Screenshot `/tmp/clowdy-native-renderer.png`.

## Gaps

The actual status item's visual placement and contrast need human verification: Electron returned bounds height 0 in this environment. Theme switching was exercised programmatically, not visually accepted. The native candidate exercised the controller and a real hidden BrowserWindow, not the complete app's close/import/quit handlers or trusted IPC wiring end to end. Full packaged lifecycle, OS menu clicking, crowded/fullscreen menu bar and crash recovery remain unverified. The running app was never restarted. No Windows work or full repository test suite.

## Stage 2 integration contract

Consume `NativeActivitySnapshot` version 1 through the same renderer publisher and parser. It carries status, all four counts and Space groups containing stable entry ids, labels, depth, state flags and a `NativeActivityTarget` (projectId/chatId plus optional runId/newDraftId). Keep target revalidation in `openNativeActivity` before navigation. Live Activities should have an independent preference rather than using snapshot.enabled, which currently means menu bar opt-in. Route the validated snapshot to each native consumer at main's composition point. Give each consumer invalidate/dispose hooks for reload, crash and quit. If Live Activities alone must keep activity current with no visible window, extend the retained-renderer lifetime predicate to either enabled native surface. Keep notification delivery independent.

## Follow-up verification and brand correction

The approximate procedurally drawn icon was replaced with the exact foreground paths of `assets/icon-light.svg`, rasterized monochrome with a transparent background into `main/nativeActivityIcon.ts`. The 36px image is registered at scaleFactor 2 for an 18pt status item. Native candidate recheck passed exit 0; combined icon and four single-digit counters measured 115pt wide through Tray bounds. The system still reported bounds height 0, so actual status-bar visibility and visual contrast remain unaccepted.

The parent authorized a separate narrow fix in `packages/components/src/Loader/Loader.tsx` after navigation exposed an existing shared component compilation defect. The observing-components Babel plugin wrapped the inline async lazy factory with observer because it contained a nested component returning JSX. React.lazy therefore received a memo object instead of a callable factory. Hoisting the named lowercase async factory keeps it callable and leaves the nested component observable. Independent diff review confirmed unchanged lazy imports and fallback semantics; existing Loader tests (2) and scoped Biome passed exit 0, as did desktop typecheck. Keep this fix separate from the native indicator commit.

See `lifecycle-checks.md` for the subsequent full isolated app checks, which supersede the earlier navigation limitation when they pass.
