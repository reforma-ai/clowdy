# Clowdy monorepo

Follow @GITFLOW.md for Git. Keep active feature research, plans, and handoffs under `.clowdy/work/<slug>/`, and durable docs or domain maps under `.clowdy/docs/`.

For a multi-stage delivery plan, track the feature or epic in Clowdy and create or reuse one child task per planned stage. Record the keys in the plan, reference the plan from the tasks, and link the tasks to the coordinating and working chats before implementation. Keep these links current as the plan changes.

Maintain `CHANGELOG.md` when a major user-facing feature is implemented, grouped by calendar date rather than shell version. Mark features awaiting integration accordingly and update their status when they land. Omit routine fixes, styling tweaks, refactors and individual commit entries. Keep the README feature overview current and distinguish previews from available features.

Write repository content in English, including specs, documentation, plans, research notes, code comments, identifiers, test titles, and commit messages. Use the user’s preferred language for chat titles, questions, progress updates, and replies. If they haven’t specified a preference, use the language they’re writing in.

Product spec: `spec.md`. Visual language: `DESIGN.md`. License: Apache-2.0 (`LICENSE`, `NOTICE`); the name and the logo are not licensed (`TRADEMARKS.md`), and the code adapted from Reforma is the project's own under the same license, as `NOTICE` says. A new package gets `"license": "Apache-2.0"`.

Align related headings, controls, and rows to a common grid. Use the spacing tokens from `DESIGN.md`. Keep corresponding gaps and insets equal where the layout calls for symmetry, and follow the patterns in neighboring UI.

Before finishing a layout or styling change, inspect screenshots of the rendered UI at relevant widths and states. Check alignment, spacing, and overflow. Measure gaps in the rendered UI when they are hard to judge by eye, and fix visible inconsistencies in the changed area.

UI text that is a phrase or a single sentence ends without a period: a label, description, hint, placeholder, note, empty state, toast, or error (`Not signed in`, `Sign in to see your limits`, `Couldn't read the usage`). A period dangling after one sentence looks broken in the interface. Keep periods only in text of two sentences or more. This covers the daemon's messages that the app shows (`detail`, setting descriptions, sign-in messages).

Use natural phrases and separate independent metadata with layout or ordinary punctuation. Avoid decorative middle dots in product copy. A primary action names the requested operation. Automatic follow-up actions such as Sync are described in settings and when they are running or fail.

Never show a tooltip over text that is already visible in full on the control. Tooltips are for extra context (such as a shortcut, full path, or disabled reason) or for text that is actually truncated or hidden by the layout.

In Settings, a button that opens the browser is the shared `LinkButton` (no plate, with the arrow or the site's logo), and a button that acts inside the app is `filled`, never a text-only `filling` (`DESIGN.md`, Buttons).

Ongoing work in a toast uses `toast.progress`. The title shimmers when progress is unknown. Supply a total and report completed units to show a horizontal bar for measured work, such as removing a set of worktrees. A state that lasts and has no end to measure, such as a device that is reconnecting, uses `toast.status`, which has the one spinner.

Interactive list rows must use the shared `@clowdy/components/List` components: `Menu`/`MenuItem`, `ListBox`/`ListBoxItem`, or `GridList`/`GridListItem`, as appropriate. Keep the shared sliding hover and keyboard highlight across rows and groups; do not replace list items with standalone buttons, hand-built rows, or separate hover backgrounds. If a list needs behavior the components lack, extend the shared components instead of building a parallel list.

A feature works the same on this computer and on any other device: both are a connection to a daemon. Take the device's transport, session or ID from the caller and ask `transport.capabilities` what it can do, instead of asking whether it is the local one. `packages/app/src/daemon/deviceBranches.test.ts` lists the few files that may treat this computer specially, each with its reason. A command the daemon gains needs a decision in `BACKEND_WORKSPACE_COMMAND_POLICY` (`packages/protocol/src/backendWorkspace.ts`), with `since` when older devices do not know it.

## Layout

| Path | What |
| --- | --- |
| `apps/desktop` | Electron app for macOS and Windows: main, preload, and the React + Vite renderer. Read its `AGENTS.md` first. |
| `apps/mobile` | Capacitor app for iPhone, iPad and Android, bundling `@clowdy/app` with explicit native transport and secure credential storage. Native projects live under `ios/` and `android/`. |
| `apps/web` | The web pages the collaboration backend serves, built into the Linux server package (`apps/daemon/server/README.md`, Web pages). Browser only: no Electron, no Node. |
| `apps/demo` | The interactive demo of the app for the website: the real renderer on made-up data, built into a static folder. Read its `README.md`. |
| `packages/components` | Design system components (React Aria based). Read its `AGENTS.md` before writing UI. |
| `packages/styles` | Design tokens, reset, fonts, UnoCSS config. |
| `packages/file-manager` | File tree and text editor over any file system provider (forked from Reforma): the side panel's Files tab. Read its `AGENTS.md`. |
| `packages/icons` | Icon packs, generated into `dist/` by `bun run build`. |
| `packages/lib`, `packages/constants` | Shared helpers and constants, consumed as source. |
| `packages/config-typescript` | Shared tsconfig presets and ambient type shims. |
| `assets` | The app icon as SVG, light and dark (`icon-light.svg`, `icon-dark.svg`), for the README and other docs. `apps/desktop/build/icon.png` (Windows) is the render of `icon-light.svg`; the macOS icon is `apps/desktop/build/Clowdy.icon`. |

`apps/daemon`, `packages/protocol`, and the rest of the spec's structure appear when their stage starts.

## Find code

Use CodeGraph before searching or reading to locate symbols, call paths, and callers. The index is `.codegraph/`, built by `./clowdy index`.

- MCP: discover `codegraph_explore`; name a symbol, file, or question for source and call paths, including dynamic dispatch.
- Shell fallback: `codegraph explore "<symbols or question>"`.
- Failure or missing index: run `./clowdy index`, then retry. Never run `codegraph init` directly.
- Exact strings, imports, env keys, comments, or TODOs → `rg`; filenames → glob or `rg --files`; docs, config, or graph-skipped files → search, then read.

## Tooling

- **Bun only**, never npm/pnpm. Node >=22.12. TypeScript 7 (`typescript` package). Build orchestration: Turborepo.
- `./clowdy dev` runs the app, rebuilding the renderer and reloading the window as you edit (with production React, which is much faster; `CLOWDY_REACT_DEV=1 ./clowdy dev` brings back React's warnings); `./clowdy build [mac|win]` builds the unpacked app into `apps/desktop/release/`; `./clowdy sync icons` pulls the icons from Figma. `./clowdy server build [linux-x64|linux-arm64]` builds the Linux server package and `./clowdy server install <user@host>` installs it over ssh (`apps/daemon/server/README.md`). Where `./clowdy` cannot run (Windows), use `bun run clowdy <command>`.
- `./clowdy licenses` regenerates `THIRD-PARTY-LICENSES.md` (the credits file the About page links to) from the production dependencies of `apps/desktop`, `apps/daemon` and `apps/web` plus the hand-written entries in `scripts/licenses-extra.md`. Run it and commit the file when those dependencies change.
- Tests: root `bun run test` runs workspace suites through Turbo. Packages using Vitest run `bun run test` (add files or flags: `bun run test src/x.test.ts -t <name>`), never bare `bun test` and not `bunx vitest`: the script starts Vitest on Node through `scripts/vitest.ts`, which skips the `node` Bun puts on the path of a process it started (an agent's shell), since some tests pass only on Node; the exception is `apps/daemon`, whose tests run with `bun test` because they need Bun's runtime (`bun:sqlite`). Lint: `bun run lint` (Biome); fix with `bun run lint:fix` in a package. Types: `bun run typecheck`. Both also check the root `scripts/`; the lint also checks `.github/` and the root config files.
- During feature work, run the local checks needed for the change. Run the full test suite after the features have been merged into `next`, so one run checks the combined changes, then fix any problems it reveals. Outside autopilot, ask the user before running the full suite. In autopilot, only the primary agent may run it, at the very end before considering the task complete.
- Choose checks for the scope and risk of the change. Small changes can use focused tests, lint or a direct UI check; run broader checks when integration risk or the change warrants them. A one-line or one-value fix (a condition, a CSS value, a label) gets the edit, one focused check and a commit: no new test, no run that proves a test fails without the fix, no whole test file, full typecheck or broader gate, unless it touches a shared contract or several files. In a Vitest package, `bun run test --last-failed` reruns the previous failures; in `apps/daemon`, use `bun test <file> --timeout 20000` and optionally `-t <name>`. Report what was checked and any material gaps.
- **Biome** (root `biome.json`) does the lint, the formatting and the import order; there is no ESLint and no Prettier. The style is Reforma's, so its code ports across without a rewrite: 4 spaces, 120 columns, single quotes (double in JSX), semicolons, no spaces inside JSX braces (`className={styles.x}`), arrow parentheses only when needed (`x => x`), imports in blocks (packages, then local files, then types). `bun run lint:fix` in a package writes the format and the import order, so do not run it over files you did not change. A finding is fixed in the code or suppressed on its line with `// biome-ignore lint/<group>/<rule>: <reason>`; a rule is switched off for everyone only in `biome.json`. Two import boundaries live there as overrides: `packages/file-manager` may import only `@clowdy/components`, `@clowdy/i18n`, `@clowdy/icons` and `@clowdy/lib` (its core outside `src/react` also has no React, DOM or CodeMirror view), and `apps/daemon` may not import the root of `@clowdy/lib`. The repository was reformatted once, in a commit that `.git-blame-ignore-revs` lists (`git config blame.ignoreRevsFile .git-blame-ignore-revs`).
- Root `bunfig.toml` blocks resolving versions under 3 days old (`minimumReleaseAge`). For an urgent fix use `bun add <pkg>@<version> --minimum-release-age 0` and say so in the PR.
- Electron 45 downloads its binary on first use (`./clowdy dev` imports it), not at install time.
- Design system, icons, and components were forked from Reforma. Icons come from Reforma's Figma file: draw them there and run `./clowdy sync icons` (see `packages/icons/README.md`; the token is shared with Reforma's `./reforma sync icons auth`). There is no Figma sync for tokens: edit them by hand (see `packages/styles/AGENTS.md`).
