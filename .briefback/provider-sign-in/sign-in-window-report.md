# Guided provider sign-in

CLO-1231, checked on 2026-12-31 in `/Users/bionic/Clowdy/workspaces/clowdy/GEZFMW1Z/clowdy`.
Branch: `kachurun/provider-sign-in-window`, started from the coordinating branch. Independent review and integration belong to the coordinating chat.

## Delivered

- Shared numbered-step window for pasted codes, device codes, links and commands, plus the terminal window with an instruction line
- Opens immediately with a starting state, cancels on dismissal even when the start request is still in flight, keeps failures with retry, clears pasted secrets and accepts another code after rejection
- Provider cards keep a compact action that reopens daemon-managed login sessions, including after a renderer reload
- Composer, started signed-out chats and usage popovers open the window in place on the captured caller transport, without losing the draft
- No-provider setup still opens Settings
- GitHub CLI, GitLab and GitHub App use the same window. Terminal failures keep output and offer retry
- English, Spanish and Russian copy, with old inline plate styles and messages removed

## Checks

`bun install --frozen-lockfile`: exit 0, no dependency changes.
Generated prerequisites: icons build and i18n build passed.

From `packages/app`:

- `bun run test src/features/settings/providers/ProviderSignInDialog.test.tsx src/features/settings/providers/SignInWindow.test.tsx`: 15 passed
- Focused `ProvidersPage.test.tsx` sign-in cases: 8 passed, 95 skipped
- `bun run test src/features/chats/ComposerModel.test.tsx -t 'opens sign-in|with no provider on'`: 9 passed, 67 skipped. Includes local button, enrolled-device Enter, completion followed by send with the draft intact, and a started chat
- `GitHubAppConnection.test.tsx`, `GitLabSection.test.tsx`, `GitHubSection.test.tsx`: 8, 9 and 23 passed respectively. GitLab was checked again after adding terminal retry and success close
- `bun run test src/daemon/fixtureTransport.test.ts -t 'runs a sign-in|cancels a sign-in'`: 2 passed, 94 skipped
- `bun run typecheck`: exit 0
- `bun run lint`: exit 0, 1900 files

From `packages/i18n`: build, typecheck and lint passed.
From `apps/daemon`: focused `test/providers-login.test.ts` 27 passed, typecheck and lint passed. Final Grok environment addition also received focused lint.
`git diff --check`: exit 0. The full suite was not run.

The new tests target the new shared window and lifecycle. Existing card and composer suites were updated instead of duplicated. The terminal retry and cancellation-during-start cases have distinct failure outcomes.

## Visual verification

Used the isolated fixture renderer and hidden Electron screenshot script. All five kinds were inspected in light and dark at 1440 × 900, with a pasted-code drawer at 390 × 844. Also checked starting, failure and bad-code states. Screenshots are 2× captures. The fixture state is synthetic and no real login was opened.

Measured settled step gaps at 16 px, matching spacing-xl, with aligned number and control columns. The phone render has the same 16 px step gaps, 20 px outer content inset and no horizontal overflow. The normal control gaps follow spacing-sm (6 px), with spacing-md (8 px) from the 24 px step markers. Two desktop captures caught the shared opening animation, so their logged scaled gaps are 15.7–15.9 px. Other captures and the settled phone show 16 px. No changed-area spacing or overflow defect was visible. Existing phone Focusable warnings appeared in the underlying Settings drawer.

The provider-card fixture screenshots exercise the actual window and lifecycle wrapper. The composer was verified through focused interaction tests. A separate attempt to script a composer screenshot did not find its sign-in button, so no composer screenshot is claimed. The renderer was stopped after capture.

## Browser opening

[Detailed audit](research/browser-opening.md).

Claude Code, Copilot and Kimi open a browser by default and honor BROWSER. On macOS/Linux the login environment uses a successful no-op opener, keeping the printed link and login waiting state. GitHub CLI also receives GH_BROWSER. Local Codex on macOS bypasses BROWSER through NSWorkspace, and the current Antigravity ACP login ignores it. Every browser step includes a note for an already-open page. Grok 2.0 uses NO_OPEN_BROWSER=1 and remains the link-only kind, with Grok as the site name.

Runtime probes used isolated temporary homes and environments. Kimi evidence came from source because it is not installed. Actual OAuth completion and Windows were not exercised. No real credentials or signed-in homes were touched.

## Remaining outside the owned paths

1. GitHub App status has no account identity. Its success toast names the GitHub App connection instead of inventing an account name. A named-account toast needs a protocol and daemon response change
2. TerminalInfo has no provider association, and TerminalsStore.signIns is an in-memory map populated only by startSignIn. Existing terminal logins reopen while the renderer lives, but cannot be associated back with their provider after a full renderer reload or from another client. Reliable recovery needs daemon terminal metadata plus TerminalsStore recovery outside this assignment. Daemon-managed browser/code sessions already recover from the card
3. Antigravity documents `agy login --no-browser`, but using that instead of its current ACP login arguments would change the provider implementation outside this assignment. The window already handles its self-opened tab
4. Independent review, integration with Grok 2.0 and Cursor removal, and resulting conflict resolution remain with the coordinating chat. Cursor-specific tests were deliberately left for its removal thread

## Commits

- `c63f484b6`: browser-opening environment and audit
- `6efcdc404`: shared window, provider/source-control integration, fixtures, translations and focused tests
- `aa0fa982c`: composer, read-only chat and usage entry points

## Screenshots

- [provider-signin-paste-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-paste-light.png)
- [provider-signin-paste-dark.png](/tmp/clowdy-provider-sign-in-review/provider-signin-paste-dark.png)
- [provider-signin-device-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-device-light.png)
- [provider-signin-device-dark.png](/tmp/clowdy-provider-sign-in-review/provider-signin-device-dark.png)
- [provider-signin-link-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-link-light.png)
- [provider-signin-link-dark.png](/tmp/clowdy-provider-sign-in-review/provider-signin-link-dark.png)
- [provider-signin-terminal-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-terminal-light.png)
- [provider-signin-terminal-dark.png](/tmp/clowdy-provider-sign-in-review/provider-signin-terminal-dark.png)
- [provider-signin-command-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-command-light.png)
- [provider-signin-command-dark.png](/tmp/clowdy-provider-sign-in-review/provider-signin-command-dark.png)
- [provider-signin-paste-dark-phone.png](/tmp/clowdy-provider-sign-in-review/provider-signin-paste-dark-phone.png)
- [provider-signin-bad-code-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-bad-code-light.png)
- [provider-signin-failure-light.png](/tmp/clowdy-provider-sign-in-review/provider-signin-failure-light.png)
- [provider-signin-starting-dark.png](/tmp/clowdy-provider-sign-in-review/provider-signin-starting-dark.png)
