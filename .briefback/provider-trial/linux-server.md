# Providers on a Linux server: install, update, sign-in (CLO-491)

Measured on 2026-12-03 in a throwaway Ubuntu 24.04 arm64 container (`apps/daemon/server/test-host/host.sh up clo491-host 2233`, systemd and sshd, OrbStack), with the server package built by `./clowdy server install` (versions 403, then 404 with the changes below). The app's own tunnel code (`createRemoteService`, `src/main/remote`) connected to it, and the daemon's HTTP API answered `GET /v1/agents`, `agent.maintain`, `agent.signIn` and `agent.cancelSignIn`. No account was used: no sign-in was finished, no code was entered, no credential of this Mac went to the container, and no prompt reached a model. Each login program was run in the container with an empty `HOME` (or through the daemon) and stopped after 10 to 15 seconds.

The host as it comes from `host.sh`: `curl`, `git`, `bash`, `tar`, `xz`; no Node.js, npm or `libatomic1`.

## 1. The page lists the host's agents

`GET /v1/agents` through the tunnel returned 11 agents with the host's own paths (`/home/clowdy/.local/bin/claude`, `.../provider-clients/kimi/<id>/node_modules/.bin/kimi`) and versions; on the fresh host all 11 were `missing` and `canInstall` was true for 10 of them (Cursor has no installer). The Mac's agents never appeared.

## 2. Update runs the CLI's own updater on the host

| Agent | Setup | Result |
| --- | --- | --- |
| Claude Code | vendor script, then `install.sh 2.1.330` | `Updated from 2.1.330 to 2.1.332` (`claude update`; the install had put the account on the `stable` channel, so it stopped at 2.1.332, not 2.1.335) |
| Codex | `npm install -g @openai/codex@0.170.0` with npm's prefix at `~/.npm-global` | `Updated from 0.170.0 to 0.173.0` (`codex update` ran `npm install -g @openai/codex`) |
| Codex, npm prefix elsewhere | the copy under `~/.npm-global/bin`, npm's prefix `~/.local/node22` | `Update ran successfully!` and the new copy landed under the other prefix; the card read the old one and said current. A setup problem of the host, noted here because the card cannot tell |
| Grok, Antigravity, Cursor | the latest, installed by the app (Cursor by hand) | `Already up to date (1.0.100).`, `You are already on the latest version.`, `Already up to date` |

The managed npm copies (Kimi Code, Qwen Code, Copilot, OpenCode, Pi) were installed at the latest release, so their update path (a newer release beside the old one) had nothing to update. Antigravity's release check was `unknown` on Linux (no manifest name for it); fixed.

## 3. Install, with and without what it needs

- Codex with no Node.js or npm: the job failed with `Install Node.js and npm in the selected environment, then try again`, shown on the card; true (`which node npm` empty).
- With apt's Node 18 and npm: Codex installed (`0.173.0`, `provider-clients/codex/...`). Kimi Code and Qwen Code refused with `Install Node.js 22.19.0 or newer in the selected environment` and `... 22.0.0 ...`; true (Kimi's bundle fails to parse on Node 18).
- With Node 22 (nodejs.org tarball, checked against its SHASUMS, in `~/.local/bin`): Kimi Code 2.8.1, Qwen Code 0.29.2, Copilot 1.0.119, OpenCode 2.4.4 and Pi 1.7.0 installed by the button, in parallel, in about a minute.
- Vendor scripts (read before they ran): Claude Code (`curl`, `bash`) 2.1.335, Grok 1.0.100 and Antigravity 1.5.22 installed. Claude Code with `curl` hidden: `Either curl or wget is required but neither is installed`, the script's own words, which name what is missing.
- Hermes (script of 1350 lines, read): failed with `sudo: a password is required sudo: a password is required ✗ pm install failed`. The cause is in the output above those lines: its Node.js needs `libatomic.so.1`, the script runs `sudo -n apt-get install -y libatomic1` and the account has no password. With `libatomic1` installed it installed. The card now says `Hermes needs the libatomic1 package on this server: install it as an administrator ...` (`Provider.installer.explainFailure`), checked again on the host after removing the package.
- Cursor has no installer in Clowdy; installed by hand (`curl https://cursor.com/install | bash`, read first) to run its login.

## 4. Sign-in: what each login does on a server

| Agent | Command the daemon runs | What it prints with no account | On a server |
| --- | --- | --- | --- |
| Claude Code | `claude auth login --claudeai` | `Opening browser to sign in…`, `If the browser didn't open, visit: https://claude.ai/oauth/authorize?<id>`, `Paste code here if prompted >`; the program listens on a loopback port and reads the code from standard input | paste-code only: no card button, a note and `claude auth login` in a terminal (changed) |
| Codex | `codex login`, on a server `codex login --device-auth` | default: `Starting local login server on http://localhost:1455` and an `auth.openai.com/oauth/authorize` link whose redirect is `127.0.0.1:1455` (the program says `On a remote or headless machine? Use codex login --device-auth`); `--device-auth`: `https://auth.openai.com/codex/device` and a one-time code | device code (changed; it needs device-code sign-in allowed in the ChatGPT settings, per the Codex docs) |
| Cursor | `cursor-agent login` | `Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=…&uuid=…&redirectTarget=cli`; no listener on the host's loopback, `NO_OPEN_BROWSER` only stops the browser | link only; the program polls (not finished end to end: no account) |
| Kimi Code | `kimi login` | `Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=XXXX-XXXX` and the same code | device code, as is |
| Qwen Code | none | `qwen auth` is `(removed)`; no login command in `--help` | no login; API key |
| OpenCode | none | `opencode auth login <integration> --method <id>` (`--wizard` and a terminal without them); OpenAI has `chatgpt-token-sharing`, `chatgpt-browser`, `chatgpt-headless`, `key`; GitHub Copilot `device`; Anthropic `key`. `openai --method chatgpt-headless` printed `Enter code: XXXX-XXXXX` and `https://auth.openai.com/codex/device` with no terminal; `github-copilot --method device` asks a form and needs a terminal | an integration to choose: terminal |
| Antigravity | none (`agy acp --login` by hand) | a `accounts.google.com` link whose redirect is `https://antigravity.google/oauth-callback`, then `paste the authorization code, or the full URL of the page you land on` | paste-code: terminal |
| Copilot | `copilot login --device-code` | `To authenticate, visit https://github.com/login/device and enter code XXXX-XXXX`; the default login prints the same in a process with no display | device code, as is |
| Grok | `grok login --device-auth` | `https://accounts.x.ai/oauth2/device?user_code=XXXX-XXXX` and the code (`--oauth` forces the loopback login) | device code, as is |
| Hermes | `hermes auth add nous --type oauth --no-browser` | `Open: https://portal.nousresearch.com/manage-subscription?user_code=XXXX-XXXX`, `If prompted, enter code: ...` | device code, as is |
| Pi | none | `pi auth login <provider> [--api-key] [--no-browser]` refuses to run without a terminal; docs: on a remote machine paste the redirect URL or the code back | paste-code, many providers: terminal |

Through the daemon on the host (`agent.signIn`, then `agent.cancelSignIn`): Codex before the change showed the loopback-redirect link with no code (a button that could not finish); after it, `https://auth.openai.com/codex/device` and a code. Claude Code's session showed a link and no code with nowhere to enter one; after the change `agent.signIn` answers `Claude Code signs in with a code pasted back, which only a terminal on the server can take` and the signed-out card carries the same words in `signIn.detail`. Kimi Code, Copilot, Grok and Hermes showed their link and code, Cursor its link; `parseSignInOutput` read all of them (tests in `providers-login.test.ts` use these texts).

## Not checked

- No sign-in was finished, so none of the logins was seen to complete on a server, and the account reads (`claude auth status`, `codex account/read`, Cursor's `auth.json` under `~/.cursor` or `~/.config/cursor`, Grok's `auth.json`) were seen only as signed out.
- The Electron window was not driven: the page's data came from the tunnel the app's own `createRemoteService` makes. `apps/desktop/scripts/remote-check.ts` does not run with `bun` alone any more, because `src/main/remote/index.ts` imports `safeStorage` from `electron` (run here with a stub preload).
- Managed update of a newer npm release, a musl host, an x64 host, a host with no `bash`.
