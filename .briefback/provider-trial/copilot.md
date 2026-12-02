# GitHub Copilot CLI: install, ACP probe, what was built (CLO-488)

Measured 2026-12-02 on macOS arm64, Copilot CLI **1.0.119**, protocol v1. Probe scripts: `probe/acp-probe.mjs` (initialize + session/new), `probe/acp-script.mjs` (scripted steps). No model was called: no prompt was sent except local slash commands.

## Install (the app's own path)

Throwaway daemon: `CLOWDY_DATA_DIR=/tmp/clowdy-provider-trial/data bun apps/daemon/src/main.ts`, then `POST /v1/commands {"type":"agent.maintain","id":"copilot","action":"install"}`.

- Card before: `missing`, `canInstall: true`. After about 20 s: `ready`, `version: 1.0.119`, `release: {state: current, latestVersion: 1.0.119}`, `canUpdate: true`, `maintenanceNote` "Managed Copilot disables automatic CLI and first-party plugin updates".
- Result: a managed npm copy in `<data>/provider-clients/copilot/<uuid>/node_modules/.bin/copilot` (697 MB; the package is a loader plus the native `@github/copilot-darwin-arm64` binary, 211 MB). Nothing outside the data folder changed during the install.
- Side effect of running it: the CLI unpacks its built-in skills into `~/Library/Caches/copilot/pkg/darwin-arm64/1.0.119/` (`COPILOT_CACHE_HOME` moves it). Later probes set it.

## Probe

`initialize` (protocol 1): `agentInfo` Copilot 1.0.119; `loadSession: true`; `promptCapabilities` image and embeddedContext true, audio false; `mcpCapabilities` http and sse; `sessionCapabilities` `close` and `list` (no `title`, `resume`, `fork`, `additionalDirectories`); `auth: { logout }`; `authMethods`: one, `copilot-login` "Log in with Copilot CLI" with `_meta.terminal-auth` `{ command: <copilot>, args: ['login'] }`.

`session/new` (no prompt) answers with two `configOptions` and `modes`:

- `mode` (category `mode`): values are URLs `https://agentclientprotocol.com/protocol/session-modes#agent|plan|autopilot`. This is the working mode, not a policy.
- `allow_all` (category `permissions`, name Permissions): `off` Manual, `auto` Assisted ("LLM review approves requests it judges safe; prompts otherwise. Not a security boundary"), `on` Allow All. `session/set_config_option` takes all three; `/permissions show` then reports "Manual Approval", and "Allow All ... automatically approved" after `on`.
- No `model` option and no `thought_level` option. `session/set_config_option reasoning_effort` answers `-32602 This model does not support reasoning_effort configuration`; `model` with an unknown value is accepted and changes nothing; `session/set_model` answers `{}`.
- 33 commands in `available_commands_update`: among them `compact`, `context`, `model`, `permissions`, `allow-all`, `autopilot`, `plan`, `rename`, `usage`, `session`, `mcp`, `skills`, `review`, `research`, `fleet`.

Without an account: `HOME` pointed at an empty folder (so neither the keychain nor `gh` is found) makes `session/new` answer `-32000 Authentication required`. The CLI takes its login from the environment tokens, its own stored login, **or the person's `gh` CLI**: the debug log of an ordinary run says "`gh auth token` ... GitHub CLI authenticated with valid token". On this machine Copilot is therefore signed in through `gh`, which the owner did not do for this task.

Slash commands over `session/prompt`, all answered locally with no model call:

- `/usage` "Session Usage ... Requests: 0 AI Credits"; `/context` "not yet available. Send a message first"; `/session info`; `/env`.
- `/model` (no argument): "The model-picker dialog is only available in the interactive CLI". `/model <unknown>`: "can't be selected - only Auto mode is available on your plan". `/model auto`: "Model changed to: Copilot Fusion for this session". The owner's account is on a plan with Auto only, which would explain why no model option exists; a plan with several models was not seen.
- `/compact` on an empty session: "Failed to run /compact: Error: Nothing to compact." (the command exists and the CLI runs it itself; compacting a real conversation needs a model call and was not seen).
- `/rename X` sends `session_info_update { title: "X" }` (the standard shape Clowdy reads), then "Session renamed to: X".

Marking the client interactive (`initialize` `_meta["github.com/copilot"].interactive = true`, the documented way, `copilot help acp`) changes nothing visible without a prompt (same options, same commands); the CLI otherwise treats every client but JetBrains as automation.

Sign-in output: `copilot login --device-code` (fake `HOME`, stopped after 10 s, nobody entered the code) printed `To authenticate, visit https://github.com/login/device and enter code F16B-AC76` then `Waiting for authorization...`; `parseSignInOutput` reads both. The default browser flow was not run (it opens a browser).

Every `session/new` leaves `session-state/<id>/` in the Copilot home, also with no prompt and after `session/close` (7 folders after 7 sessions; `session/list` does not show them).

`copilot update --help` and `copilot version` ("You are running the latest version") exist, so the updater args are confirmed.

## Built

`providers/copilot.ts`: `login` args `['login', '--device-code']` and `spec.login: 'copilot login'` (the message of a signed-out run); `clientMeta` interactive; `compact: '/compact'`; the chat-title setting; permissions `ask` (`allow_all` off), `auto` (Assisted, strict), `full` (on, and Clowdy allows), default unchanged (`full`). One engine change, `conversation.ts` `modeChoice`: a select of category `permissions` carries the permission mode as a `mode` one does (Copilot's `mode` is the working mode). Tests: `test/providers-copilot.test.ts`, the Copilot-shaped options in `test/fake-acp-agent.ts`.

## Not built, and why

- **Model list**: no `model` option on this plan, `/model` is interactive only, `--model` and `COPILOT_MODEL` are launch settings (the person can put `COPILOT_MODEL` in the agent's variables).
- **Sign-in read and plan usage**: only `session/new` tells, and it leaves a folder in `~/.copilot/session-state` every time; usage is `/usage` prose ("AI Credits" of the session, not the plan). A signed-out run fails with the right message and `copilot login`.
- **Accept edits**: write rules are launch flags (`--allow-tool=write`); the session has only `allow_all`.
- **Chat titles by the CLI**: `/rename` works; whether it names a session after the first message by itself needs a model call. The setting is on, so a title that arrives is used.
- **Foreground-activity events** (`github.com/copilot` `events`: `assistant.idle`, `session.idle`): a `session/prompt` waits for attached background shells; an engine feature, not wired.
- **Elicitation forms** (`ask_user`): Copilot would ask structured questions, but Clowdy's form handler only takes its own schema.
- **A real chat**: not run (the brief: no prompt). The account is signed in through `gh`; one Auto request would show tool calls, permission requests, titles and `/compact` for real.
