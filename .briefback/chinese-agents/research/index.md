# Chinese coding agents

Research only, for the Chinese-agent part of `CLO-431`. Snapshot 2026-12-02. No product code was edited, nothing was installed globally, and no account was signed in.

## Add these, in this order

1. **Kimi Code** (Moonshot), a new provider. `@moonshot-ai/kimi-code` had 260,422 npm downloads in the week of 2026-11-25 to 2026-12-01, and `MoonshotAI/kimi-code` had 8,346 GitHub stars on 2026-12-02. `kimi acp` speaks ACP 1. Without an account, `session/new` stops with `-32000` `Authentication required`. Sign-in is `kimi login` (device code). Size: medium. Risk: Clowdy never sends `authenticate`, and this pass could not check a signed-in session.

2. **Qwen Code** (Alibaba), a new provider. `@qwen-code/qwen-code` had 241,411 downloads that same week, and `QwenLM/qwen-code` had 31,098 stars. `qwen --acp` speaks ACP 1 and stops at `session/new` with "Use /auth to sign in or configure a model first." The unconfigured handshake offers only an OpenAI API key. The Alibaba Coding Plan is configured in the TUI `/auth` or in `settings.json`, and the `qwen auth` command is marked removed. Size: medium. Risk: the plan's setup is not the auth method the handshake advertised.

3. **The coding plans as setup of clients Clowdy already runs**, not as new agents. GLM, MiniMax M Plan, Kimi membership, Alibaba Coding Plan, Volcengine Ark, and the DeepSeek API are keys and base URLs for Claude Code, Codex, OpenCode, or Pi. Size: small. Risk: Claude strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `CLAUDE_CODE_OAUTH_TOKEN`, and Codex strips `OPENAI_API_KEY` and `CODEX_API_KEY`, so an exported key never reaches those two.

4. **CodeBuddy** (Tencent), a new provider, after the two above. `@tencent-ai/codebuddy-code` had 154,862 weekly downloads. `codebuddy --acp` speaks ACP 1 and stops at `session/new` with `Authentication required`. No public repository. Size: medium. Risk: four login methods (iOA, Google/GitHub, WeChat, enterprise), no `agentInfo`, and no usage command in `--help`.

5. **MiniMax Code**, a new provider, once the machine's Node is 22.19 or newer. On Node 22.16.0 the registry launcher installs nothing and `session/new` fails. On Node 26.5.0, `session/new` stops with "Run `mcode login`". The registry package `@minimax-ai/code-acp` had 2,766 weekly downloads. The CLI it downloads, `@minimax-ai/code`, had 29,542. `MiniMax-AI/MiniMax-Code` had 2,326 stars. The M Plan can be used sooner through Claude Code or Cursor. Size: medium. Risk: the ACP `initialize` a client sees is the launcher's placeholder. The child's own `initialize` is discarded.

6. **Qoder** (Alibaba), later. `@qoder-ai/qodercli` had 23,649 weekly downloads. `qoder --acp` speaks ACP 1 and stops at authentication. `qodercli status -o json` reports `logged_in: false` with no account. It has its own credit subscription, separate from the Alibaba Coding Plan. Size: medium. Risk: proprietary, and it overlaps Qwen for the same vendor.

7. **DeepSeek Harness**, later, and only on Node 24.9 or newer. `@deepseek-ai/dsh` had 700,698 weekly downloads and the repo had 290,164 stars, which is why it stays on the list. On the default Node 22.16.0, `dsh --profile acp` exits 0 and writes nothing (`import.meta.main` is undefined). On Node 26.5.0 it speaks ACP 1, opens a session with no account, lists one model choice, and the prompt fails asking for `DEEPSEEK_API_KEY`. DeepSeek sells no coding subscription. Size: large. Risk: release candidate, Node floor, and a thin ACP profile rather than a registry agent.

## Do not add

- **Legacy Kimi CLI** 1.52.0. The registry says it is archived. Use Kimi Code.
- **`glm-acp-agent`**. A third-party process, 88 stars. It is not Zhipu's ZCode. The GLM Coding Plan already targets Claude Code, Codex, OpenCode, and Pi.
- **`zcode-acp`**. Community bridge, 108 stars, not measured. It needs the ZCode app, which has no ACP command in the Z.ai docs read here.
- **DimCode**. 4,155 weekly downloads. ACP demands credentials and advertises no auth method.
- **Trae CLI** (ByteDance). Documented as `traecli acp serve`, enterprise flagship only, no npm package, not installed here, not measured.
- **Kimchi**. In the registry, not a Chinese vendor.

## What a plan needs in Clowdy

| Plan | Own CLI with ACP | Also works through a client Clowdy already runs |
| --- | --- | --- |
| Kimi membership | Kimi Code, `kimi acp` | Claude Code, Codex, OpenCode. Pi is not named on the pages read |
| Alibaba Coding Plan | Qwen Code, `qwen --acp` | Claude Code, Codex, OpenCode, Cursor, Qoder, Hermes. Pi is not in the tool table |
| GLM Coding Plan | No official ACP CLI | Claude Code, Codex, OpenCode, Pi, and ZCode |
| MiniMax M Plan | MiniMax Code, `mcode acp`, via `@minimax-ai/code-acp` | Claude Code and Cursor on the quickstart. The CLI page says other tools share the same key |
| Ark Coding Plan | Trae CLI, not measured | Claude Code, Codex, OpenCode, Pi, Hermes |
| DeepSeek API | DeepSeek Harness, `dsh --profile acp` | Claude Code and OpenCode, pay per token, no plan |
| CodeBuddy credits | CodeBuddy, `codebuddy --acp` | The subscription is the CodeBuddy account |
| Qoder credits | Qoder, `qoder --acp` | The subscription is the Qoder account. Qoder can also take the Alibaba plan |

## Topic pages

- [inventory.md](inventory.md) — registry agents, stars, downloads
- [subscriptions.md](subscriptions.md) — prices and which client spends the plan
- [kimi-code.md](kimi-code.md), [kimi-legacy.md](kimi-legacy.md), [qwen-code.md](qwen-code.md), [minimax-code.md](minimax-code.md), [codebuddy.md](codebuddy.md), [qoder.md](qoder.md), [glm-acp-agent.md](glm-acp-agent.md), [deepseek-harness.md](deepseek-harness.md), [dimcode.md](dimcode.md)

## What was run

Registry: `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`, 46 agents, fetched 2026-12-02. npm download counts are that API's `last-week` window, 2026-11-25 through 2026-12-01. GitHub star counts are from `api.github.com` the same evening.

Each measured CLI was installed under `/tmp/clowdy-cn-agents` with `HOME`, XDG dirs, and the npm cache pointed there. The probe sent ACP `initialize` at protocol 1 with filesystem and terminal off, then `session/new`, then one prompt when a session existed. No key, token, or secret was passed in. Default `node` was v22.16.0. MiniMax and DeepSeek were probed again with Homebrew Node v26.5.0.

## Open questions

- Whether a completed `kimi login`, Qwen `/auth`, `mcode login`, `codebuddy` browser login, or `qoder login` lets `session/new` succeed without an ACP `authenticate` call. Not run.
- Whether those signed-in sessions list models, ask for permission, and emit `usage_update`.
- A machine-readable quota for Kimi, Qwen, CodeBuddy, and DeepSeek. DimCode has `dim usage --json`. Qoder has `qodercli status -o json` for login, not for credits. GLM's community agent has `/usage`, unread against a real key.
- Trae's install and handshake. No package and no binary on this machine.
- Whether Claude's own settings file can hold a third-party key that survives Clowdy's scrub. The scrub itself is in `apps/daemon/src/providers/claude/index.ts`.

## Assumptions and limits

- Popularity is the npm week and the GitHub star count above. A curl installer, which MiniMax documents, is invisible to the npm number.
- Vendor prices are copied from the pages linked in [subscriptions.md](subscriptions.md). Pages move.
- `apps/daemon/src/engine/acp` contains no `authenticate` call (search on 2026-12-02).
- Pi, Hermes, and OpenCode were not re-probed with a Chinese base URL. The claim that a plan "works through" them is the vendor's tool list, not a Clowdy session.
