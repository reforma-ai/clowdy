# Browser opening during provider sign-in

Checked 2026-12-31 for CLO-1231. Scope: the login process started by
`apps/daemon/src/providers/login.ts`, not the provider's interactive terminal.

## Result

The login process receives `BROWSER=/usr/bin/true` and
`GH_BROWSER=/usr/bin/true` on macOS and Linux. This successful no-op stops
programs that honor those variables from opening a browser before the user
presses the window's link. It does not change their printed URL, standard input,
callback listener, or authorization polling. Grok also receives
`NO_OPEN_BROWSER=1` on every platform.

| Program | Opens a browser by default | Evidence and suppression |
| --- | --- | --- |
| Claude Code | Yes | 2.1.358, `claude auth login`, in a throwaway home. A BROWSER stub was invoked, while separate `open` and `xdg-open` stubs were not. With `/usr/bin/true`, the URL and paste prompt still appeared and the process remained waiting. The [official login troubleshooting guide](https://code.claude.com/docs/en/troubleshoot-install#oauth-login-fails-in-wsl2-ssh-or-containers) documents opening the printed URL elsewhere and pasting the code. |
| Copilot | Yes | 1.0.119, `copilot login --device-code`, in a throwaway home. BROWSER was invoked, while the fallback opener was not. With `/usr/bin/true`, the URL and one-time code still appeared and the process remained waiting for authorization. The [official authentication guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) documents the device-code flow and browser opening. |
| Antigravity | Yes | 1.6.7, `agy acp --login`, in a throwaway home. It invoked the PATH's `open` stub even with `BROWSER=/usr/bin/true`. The Google URL and paste prompt appeared and the process remained waiting. The [official CLI reference](https://antigravity.google/docs/cli/reference/) documents a separate `agy login --no-browser` command, but changing the provider's login arguments is outside this implementation's scope. Its first step must also make sense when a tab is already open. |
| Codex locally | Yes | The [login server source](https://github.com/openai/codex/blob/main/codex-rs/login/src/server.rs) calls `webbrowser::open` independently of its callback server. The [browser crate](https://github.com/amodm/webbrowser-rs/blob/master/src/lib.rs) documents BROWSER support on Linux and other Unix platforms. Its [macOS implementation](https://github.com/amodm/webbrowser-rs/blob/master/src/macos.rs) uses NSWorkspace directly, bypassing BROWSER. The installed `codex login --help` has no no-browser flag. No signed-in run was performed. |
| Codex on a server | No browser required | Its existing `login --device-auth` arguments use a one-time code. Those arguments are unchanged. |
| Kimi | Yes | The [OAuth source](https://github.com/MoonshotAI/kimi-cli/blob/main/src/kimi_cli/auth/oauth.py) calls Python `webbrowser.open`, then polls independently. Python's [browser implementation](https://github.com/python/cpython/blob/3.14/Lib/webbrowser.py) honors BROWSER and accepts a successful no-op. Kimi is not installed here, so this is source evidence, not a Kimi runtime probe. |
| Grok 2.0 | Yes, suppressible | The coordinating chat supplied signed-out 2.0.31 evidence: `grok login --device-auth` prints one cursor.com URL and no code, and recognizes NO_OPEN_BROWSER while retaining the link. login.ts sets the variable to `1`. The exact value and completed authorization were not independently re-probed here. The globally installed Grok is 1.0.98 and was not used as evidence about 2.0 behavior. |

The generic BROWSER suppression also covers GitHub CLI, whose [documented
preferred override](https://cli.github.com/manual/gh_help_environment) is
GH_BROWSER. GitLab receives the same environment override, but its effect was
not independently probed. Their sign-in arguments and credential storage remain
unchanged.

## Probe isolation and limits

Every runtime login probe used a fresh temporary HOME and a fresh configuration
directory where supported: CLAUDE_CONFIG_DIR, COPILOT_HOME, XDG_CONFIG_HOME and
XDG_DATA_HOME. The probe environment was built from scratch, without inherited
provider tokens. The working directory was temporary too. PATH contained harmless
opener scripts to record attempted launches without opening a real browser.
Processes were terminated as process groups after 7–12 seconds of waiting. No code
was submitted and no account was signed out. No tokens were copied and no login was completed.
Temporary directories were removed afterward. No authorization URLs or user codes
are retained in this note.

Quoted BROWSER commands with extra arguments did not work consistently in the
native programs. In particular, Copilot fell back to `open`. Consequently the
implementation uses a plain existing executable rather than a constructed command.
Windows has no equivalent installed no-op executable, so its vendor opener is
left alone, except Grok's dedicated NO_OPEN_BROWSER switch. The window's first-step
copy must accommodate an already-open browser tab. Windows behavior was not run.

## Checks

After the BROWSER change, from `apps/daemon`:

- `bun test test/providers-login.test.ts --timeout 20000`: 27 passed, 0 failed
- `bun run typecheck`: exit 0
- `bun run lint`: exit 0, 972 files checked

These tests exercise completion, cancellation, retry, pasted-code rejection and
redaction through synthetic login programs. They do not prove a real vendor
account can complete authorization. Real completion needs the user's approval
in the vendor's page. The Grok environment switch was added after the checks
above and received a final focused lint check.
