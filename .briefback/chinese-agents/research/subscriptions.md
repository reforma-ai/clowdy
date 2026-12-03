# Subscriptions

Prices and client lists are from the vendor page named on the row. Read 2026-12-02. "Already in Clowdy" means the agent is in `PROVIDERS`. It does not mean Clowdy has a screen for that vendor's key.

Clowdy launches Claude without `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_OAUTH_TOKEN`, and Codex without `OPENAI_API_KEY` or `CODEX_API_KEY` (`apps/daemon/src/providers/claude/index.ts`, `codex/index.ts`). The comment on the Claude list says a stray key would move billing off the Claude subscription. `ANTHROPIC_BASE_URL` is not in the list. OpenCode, Pi, and Hermes have no such scrub in their provider modules. `apps/daemon/src/engine/acp` never calls `authenticate`.

## Plans

| Plan | Price on the vendor page | Clients that spend it | What Clowdy would add |
| --- | --- | --- | --- |
| Kimi membership, Kimi Code included from Plus up | Plus $19/month or $180/year, Pro $39 or $372/year, Max $99 or $948/year, Ultra $199 or $1,908/year. Annual totals are billed up front. Go has no Kimi Code quota | Own CLI. Third-party: Claude Code, OpenCode, Codex. Anthropic base URL China `https://api.kimi.com/coding/`, overseas `https://api.kimi.ai/coding/`. OpenAI-compatible base URL ends in `/coding/v1` | A Kimi Code provider for the CLI. The same membership in Claude, Codex, or OpenCode is setup of those clients, and Claude/Codex will not see an exported key |
| Alibaba Cloud Model Studio Coding Plan | Pro $50/month. 6,000 requests / 5 hours, 45,000 / week, 90,000 / month. Lite stopped taking new purchases on 2026-03-20 and renewals on 2026-04-13 | Qwen Code, Claude Code, Codex, OpenCode, Cursor, Qoder, Hermes, Cline, Kilo, and others on the page. OpenAI-compatible `https://coding-intl.dashscope.aliyuncs.com/v1`. Anthropic `https://coding-intl.dashscope.aliyuncs.com/apps/anthropic`. Key prefix `sk-sp-`. Pi is not in that tool table | A Qwen Code provider. Using the plan from Claude or Codex is setup, with the same key scrub |
| GLM Coding Plan (Z.ai) | Standard monthly prices on the migration notice: Lite $18, Pro $72, Max $160. Overview: from $18/month. Every plan has a 5-hour and a weekly credit cap (Lite 2,000 / 10,000, Pro 12,000 / 60,000, Max 28,000 / 140,000) | ZCode, Claude Code, Codex, OpenCode, Pi, Cursor, Cline, and the rest of `docs.z.ai/devpack/tool/others`. Anthropic `https://api.z.ai/api/anthropic`. OpenAI Chat Completions `https://api.z.ai/api/coding/paas/v4`. The page says the plan may not be used outside the supported tools | No new agent. Setup of Claude, Codex, OpenCode, or Pi. ZCode has no ACP command in the docs read here |
| MiniMax M Plan | Regular monthly price on the ended launch-offer page: Go $22, Explore $55, Build $132. Explore is 3× Go, Build is 7.5× Go. The intro page does not repeat the dollar amounts | MiniMax Code, by signing in. Other tools use the M Plan API key. The quickstart names Claude Code and Cursor and sets `ANTHROPIC_BASE_URL=https://api.minimax.io/anthropic` | The CLI is a provider, after Node 22.19. The plan in Claude or Cursor is setup of that client |
| Volcengine Ark Coding Plan | List price on the promotion page (the 2.5-fold discount ended 2026-11-08): Lite 40 yuan/month, Pro 200 yuan/month. FAQ, estimated on Doubao Seed 2.0 Lite in Claude Code without Agent Team: Lite about 1,200 requests / 5 hours, 9,000 / week, 18,000 / month. Pro is five times that | Claude Code, Codex, OpenCode, Pi, Hermes, Trae, Cursor, Cline, Kilo. Anthropic `https://ark.cn-beijing.volces.com/api/coding`. OpenAI-compatible `https://ark.cn-beijing.volces.com/api/coding/v3`. Not for raw API calls | No new agent. Setup of Claude, Codex, OpenCode, Pi, or Hermes. Trae CLI was not measured |
| DeepSeek API | No coding plan. Per-token billing from a balance. Models named `deepseek-flash` and `deepseek-v4-pro`. OpenAI base `https://api.deepseek.com`. Anthropic base `https://api.deepseek.com/anthropic` | Any OpenAI or Anthropic client, including Claude Code and OpenCode. DeepSeek Harness asks for `DEEPSEEK_API_KEY` | Harness is its own provider, and a large one. The API itself is setup of an existing client |
| CodeBuddy / WorkBuddy credits | China personal page: free 500 credits/month; Standard 99 yuan/month (70 on continuous monthly); Advanced 199 (140); Flagship 999 (700). The same account's credits are shared with WorkBuddy | CodeBuddy CLI and IDE | A CodeBuddy provider. Not a base URL for Claude |
| Qoder credits | Free; Lite $10/month for 1,000 credits; Pro $20 for 2,000; Pro+ $60 for 6,000; Ultra $200 for 20,000. Packs are $20 for 1,500 credits | Qoder's own apps, including the CLI | A Qoder provider. Separate from the Alibaba Coding Plan, which can also be connected to Qoder |

## Pages

- Kimi prices: `https://www.kimi.ai/help/membership/membership-pricing`. Kimi Code from Plus up, and the third-party clients: `https://www.kimi.com/en/help/kimi-code/membership-guide` and `https://www.kimi.com/code/docs/en/third-party-tools/claude-code`.
- Alibaba: `https://www.alibabacloud.com/help/en/model-studio/coding-plan` (updated 2026-11-27) and the FAQ on the same docs site. Qwen's own coding-plan setup is in the installed package `bundled/qc-helper/docs/configuration/auth.md` (Option 3).
- GLM prices: `https://docs.z.ai/devpack/transition` (published 2026-04-21; the table is labeled current standard price). Caps and the "from 18 USD" line: `https://docs.z.ai/devpack/overview`. Tools and base URLs: `https://docs.z.ai/devpack/tool/others`.
- MiniMax prices: `https://platform.minimax.io/docs/m-plan/monthly-offer` (the offer ended 2026-10-14; the regular prices are in that table). Quotas: `https://platform.minimax.io/docs/m-plan/intro`. Claude and Cursor: `https://platform.minimax.io/docs/m-plan/quickstart`. CLI sign-in: `https://platform.minimax.io/docs/m-plan/minimax-code`.
- Ark prices: `https://docs.volcengine.com/docs/ark/coding-plan-personal-new-user-promotion` and `https://ark.volcengine.com/region:cn-beijing/docs/coding-plan-personal-universal-promotion`. Quotas and base URLs: `https://docs.volcengine.com/docs/ark/coding-plan-personal-faq`. Pi is named on `https://docs.volcengine.com/docs/ark/coding-plan-personal-plan-overview`.
- DeepSeek: `https://api-docs.deepseek.com/quick_start/pricing/` and `https://api-docs.deepseek.com/`.
- CodeBuddy: `https://www.codebuddy.cn/docs/ide/Account/pricing`.
- Qoder: `https://docs.qoder.com/account/pricing`.

## What this pass did not check

No key was created and no request was sent to any of these endpoints. A vendor saying Claude Code can use the plan was not replayed inside Clowdy.
