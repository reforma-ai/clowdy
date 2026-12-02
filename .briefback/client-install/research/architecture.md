# Provider client maintenance

## Clowdy today

`apps/daemon/src/providers/types.ts` defines `Provider`, with optional account, sign-in, model and permission hooks. `providers/builtin.ts` registers ten declarations. Each provider owns its own launch spec. `engine/acp/registry.ts` builds the specs and discovers installed programs, with an explicit path override taking precedence. `engine/acp/discovery.ts` searches the login-shell PATH, daemon PATH and installation directories, and reads `--version`; it does not establish installation ownership or a latest version. `AgentRegistry.refresh()` invalidates discovery and listing caches. Its `describe()` produces ready, missing, needs-runtime or disabled, path and version. A disabled status can hide a missing program, so do not infer presence from status alone.

`GET /v1/agents` in `apps/daemon/src/http/routes.ts` decorates registry results with account state from `providers/service.ts`. `agents.refresh` in `commands/agents.ts` refreshes discovery, accounts and models and announces changes. `packages/protocol/src/agents.ts` defines `AgentInfo`; `ProviderCard.tsx`, `Account.tsx`, `providerView.ts` and `useAgentCommands.ts` render status and send commands. Existing sign-in runs asynchronously and reports a session on `AgentInfo`, a useful precedent for jobs. The daemon runs on whichever environment the desktop is connected to; installer and version probes must run there, not in the renderer.

## Current methods and release sources

- OpenAI documents `npm install -g @openai/codex@latest` and `brew upgrade --cask codex` for Codex in its [Goals quickstart](https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex). These are different ownership paths; npm installation is not safe evidence that an existing executable belongs to npm. The [Codex CLI guide](https://developers.openai.com/codex/cli/) covers initial installation and login. Native Windows behavior and node prerequisites were not checked here.
- [Claude Code](https://code.claude.com/docs/en/overview) recommends its native installer on macOS, Linux and Windows, which auto-updates. Homebrew and WinGet installs are managed separately and do not auto-update; Homebrew has distinct stable and latest channels.
- [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) offers npm on all platforms (Node 22+), Homebrew on macOS/Linux, WinGet on Windows, and a native script on macOS/Linux. Its [reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference) documents version pinning and cached auto-updates.
- [OpenCode](https://opencode.ai/docs/) lists multiple installers, with native binaries for Windows. [Its migration guide](https://opencode.ai/docs/migrate-v1) says v1 and v2 use the same command, and the v2 curl installer replaces v1. Do not compare against the wrong release line or overwrite a v1 install.
- Antigravity, Cursor, Grok, Hermes, OMP and Pi vendor-specific installation, architectures, version channels and ownership rules were not verified in this research. They need independent source review before automatic actions.

## Comparable implementations

[BB's provider bridge protocol](https://github.com/get-bb/bb/blob/main/docs/provider-bridge-protocol.md) declares maintenance capability per provider. Its bridge owns discovery, version/source comparison and action decision; the host chooses environment, serializes and supervises execution, streams output and verifies fresh status. The display command is not executed as shell input. [BB OpenCode v2](https://github.com/iamEvanYT/bb-plugin-opencode2) documents npm installation and `opencode2 upgrade`, plus host-specific status. Its command name reflects that plugin's verified versions and must not be assumed to match today's OpenCode release.

Orca's current [update definitions](https://github.com/stablyai/orca/blob/main/src/main/agent-cli-update/agent-cli-update-agents.ts) select different release sources and plans per agent; OpenCode's source depends on installed major, Cursor uses ACP registry, and Hermes offers manual update because it restarts gateways. Codex `update` is offered only from 0.126.0. Orca's [own-install discovery](https://github.com/stablyai/orca/blob/main/src/main/agent-cli-update/agent-cli-own-install.ts) resolves real paths, rejects explicit wrapper overrides and its own managed copies. Its [service](https://github.com/stablyai/orca/blob/main/src/main/agent-cli-update/agent-cli-update-service.ts) bounds concurrent version probes, caches and deduplicates checks, and tracks in-flight update runs. Its [release lookup](https://github.com/stablyai/orca/blob/main/src/main/agent-cli-update/agent-cli-latest-release.ts) uses bounded requests and validates versions. These are observations, not proof its update policy satisfies Clowdy's stricter pin and active-run requirements.

## Limits

This is static inspection and current source research, not a working installation or remote-flow check. It does not establish a way to distinguish all npm-managed installs from pinned or externally managed installations. Unknown ownership, network failure, unparseable versions and unsupported platforms must remain explicit unknown or manual cases. Further review should establish run-state locking and lifecycle races across all launch paths before enabling automatic mutation.

## Additional provider coverage (2026-12-02)

[Claude Code setup](https://code.claude.com/docs/en/setup) describes separate stable and latest channels, version limits and npm postinstall. Its recommended native installer manages its own versions; an npm latest check cannot establish the channel or constraints of an existing installation. Running sessions can retain executable files, so updates must not remove their old versions.

[OpenCode](https://opencode.ai/docs/) v2 uses `@opencode/cli`; [the migration guide](https://opencode.ai/docs/migrate-v1/) explains that v1 and v2 share a command and configuration and migration can affect plugins. Do not silently migrate v1. The [ACP guide](https://opencode.ai/docs/cli/acp/) documents v2's ACP command, but compatibility with Clowdy remains unverified. The v1 and v2 release channels require separate checks.

## Built-in provider coverage, 2026-12-02

| Provider | Official methods and implications | Clowdy coverage |
| --- | --- | --- |
| Codex | npm and Homebrew have separate ownership; [OpenAI guide](https://developers.openai.com/codex/cli/) | Managed npm install/update on macOS and Linux x64/arm64; external installs use guide |
| Claude | [Anthropic setup](https://code.claude.com/docs/en/setup) documents native, Homebrew and WinGet; channels and managed policies can pin versions | Published latest release comparison and managed npm installation; updates use the guide because effective MDM/server policy is unknown |
| OpenCode | [Installation](https://opencode.ai/docs/) and [migration](https://opencode.ai/docs/migrate-v1/); v1 and v2 have incompatible configuration and separate releases | Managed npm install chooses v1 explicitly and falls back to the guide if existing state or custom config might belong to v2; existing v1 and v2 are compared only to their own release line |
| Cursor | Cursor CLI documents Unix and Windows installers and its own updater | Manual only; the documented CLI guide redirected to an unrelated site when checked, so no link is exposed |
| Copilot | [GitHub](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) documents npm, Homebrew, WinGet and native installers; prerelease/pins differ | Manual guide; no ownership or channel detection |
| Antigravity | [CLI setup](https://antigravity.google/docs/getting-started?tab=cli) has separate Windows and Unix installers | Manual guide; desktop and CLI ownership not inferred |
| Grok | [xAI package](https://www.npmjs.com/package/@xai-official/grok) documents npm/native methods with distinct update paths | Not changed here; another thread owns its provider |
| Hermes | [Hermes installation](https://hermes-agent.nousresearch.com/docs/getting-started/installation) varies by platform and gateway | Manual guide; CLI updates can affect gateway |
| OMP | [OMP](https://omp.sh/docs/install) supports package managers, pins and stable/canary channels | Manual guide; active channel not inferred |
| Pi | [Pi upstream](https://github.com/earendil-works/pi/blob/stable/packages/coding-agent/README.md) documents npm and native installs; package name changed | Manual guide; adapter compatibility with the current npm package is unverified |

Managed npm jobs run on the connected daemon, including a remote Linux daemon; actual remote execution has not been exercised. Windows automatic jobs are not offered: process spawning, command shims and atomic publication need native verification. Manual vendor instructions remain available. No provider installed outside disposable local directories was changed during development.

## Further coverage, 2026-12-02

[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) offers npm, Homebrew, WinGet and a Unix installer with pinned versions; prereleases are separate. The current npm package has no lifecycle scripts, but the vendor asks for scripts to be enabled in general. Clowdy installs with scripts disabled and verifies the binary, so a future release needing scripts fails instead of being published as ready. For managed copies, `COPILOT_AUTO_UPDATE=false` also disables automatic first-party plugin updates ([GitHub reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)). External or pinned copies remain manual.

The pinned [pi-acp 0.0.35 adapter](https://registry.npmjs.org/pi-acp/0.0.35) recommends the current `@earendil-works/pi-coding-agent` package and needs Pi 0.81 or newer. The package and adapter have not been checked together through ACP; older installations may use a different package name. Pi remains manual until compatibility is established. Antigravity's installer writes to a user binary directory by default; OMP has multiple owners and stable/canary channels; Hermes updates may affect its gateway. Their provider guides remain manual rather than guessing ownership. Grok is owned by another thread and remains unchanged.
