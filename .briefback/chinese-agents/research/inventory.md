# Inventory

Fetched 2026-12-02 from `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` (document `version` `1.0.0`, 46 agents). Download counts are npm `last-week`, 2026-11-25 through 2026-12-01. Star counts are GitHub that evening. A blank repo means the registry entry has none.

Clowdy's built-in agents on this worktree are Claude Code, Codex, Cursor, OpenCode, Antigravity, Copilot, Grok, Hermes, and Pi (`apps/daemon/src/providers/builtin.ts`). The task text still names Gemini and omp. None of the rows below is one of the built-in agents.

## Chinese vendor, or a CLI sold for a Chinese coding plan

| Agent | Vendor | Registry id and version | Install the registry names | ACP command | Repo stars | npm downloads |
| --- | --- | --- | --- | --- | --- | --- |
| Kimi Code | Moonshot AI | `kimi-code` 2.8.1 | `npx @moonshot-ai/kimi-code@2.8.1` | `kimi acp` | 8,346 | 260,422 |
| Kimi CLI (legacy) | Moonshot AI | `kimi` 1.52.0 | GitHub release tarball. No macOS x64 archive in the entry | `kimi acp` | 11,387, archived | not an npm package in this entry |
| Qwen Code | Alibaba Qwen | `qwen-code` 0.29.2 | `npx @qwen-code/qwen-code@0.29.2` | `qwen --acp --experimental-skills` | 31,098 | 241,411 |
| CodeBuddy | Tencent Cloud | `codebuddy-code` 2.188.1 | `npx @tencent-ai/codebuddy-code@2.188.1` | `codebuddy --acp` | no repo | 154,862 |
| Qoder | Alibaba (Qoder) | `qoder` 1.1.104 | `npx @qoder-ai/qodercli@1.1.104` | `qoder --acp` | no repo | 23,649 |
| GLM Agent | Stefan de Vogelaere, for Zhipu's plan | `glm-acp-agent` 1.19.0 | `npx glm-acp-agent@1.19.0` | `glm-acp-agent` | 88 | 12,409 |
| MiniMax Code | MiniMax | `minimax-code` 0.8.1 | `npx @minimax-ai/code-acp@0.8.1` | `code-acp acp`, which runs `mcode acp` | 2,326 (`MiniMax-AI/MiniMax-Code`; the registry entry has no repository, the launcher's `package.json` does) | 2,766 for `@minimax-ai/code-acp`, 29,542 for `@minimax-ai/code` |
| DimCode | ArcShips | `dimcode` 0.5.36 | `npx dimcode@0.5.36` | `dimcode acp` | no repo | 4,155 |
| DeepSeek Harness | DeepSeek | not in the registry | `npm install @deepseek-ai/dsh@0.2.2-rc.5` | `dsh --profile acp` | 290,164 | 700,698 for `dsh`; 652,651 for `@deepseek-ai/dsh-acp`, which has no bin |

Qoder's vendor is Alibaba Cloud Community, "Introducing Qoder" (July 10, 2026) and later posts on `alibabacloud.com/blog`. The registry author line only says "Qoder AI".

`@deepseek-ai/dsh-acp@0.0.1-rc.1` is a library. The command is the `dsh` bin. Its `engines.node` is `>=24.9.0`.

## In the registry, not a Chinese coding agent

- **Kimchi** (`kimchi` 1.43.4, `kimchi --mode acp`). Site `kimchi.dev`, repo `getkimchi/kimchi`, 2,288 stars. The registry and the repo do not name a Chinese vendor.
- **Muse Code** is Meta. **amp-acp** wraps Amp; the wrapper author is not the vendor.

## Documented, not in the registry, not measured

- **Trae CLI / TraeCode** (ByteDance). `https://docs.trae.cn/cli_agent-client-protocol` says `traecli acp serve` and `traecli --acp`. `https://docs.trae.cn/cli_about-trae-code-cli-2` says only the enterprise flagship plan can use CLI 2.0. `npm view traecli` was 404. `command -v traecli` found nothing.
- **ZCode** (Zhipu). `https://docs.z.ai/devpack/tool/zcode` is a desktop app configured with an API key. No ACP command on that page. `command -v zcode` found nothing.
- **zcode-acp** (`william0wang/zcode-acp`, 108 stars) is a community bridge that launches `zcode app-server`. Not installed.
- **Ark CLI** (`@volcengine/ark-cli`, 8,762 weekly downloads) configures other tools for the Ark Coding Plan. It is not itself an ACP agent. Not probed.
- **Baidu Comate** and **Lingma** do not appear in this registry snapshot.

## Sources

- Registry JSON, 2026-12-02
- `https://api.npmjs.org/downloads/point/last-week/<package>`
- `https://api.github.com/repos/<owner>/<repo>`
- bb icon list, read only: `/tmp/bb-ref/bb/plugins/provider-acp/src/registry-icons.ts` names the same registry ids. bb's `known-agents.ts` does not special-case these Chinese CLIs.
