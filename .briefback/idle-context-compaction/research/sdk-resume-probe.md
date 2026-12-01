# Pinned SDK resume probe

Research snapshot: 2026-12-01. Question: after a long idle, does a new Claude process resumed the way the Agent SDK resumes a session attach `clear_tool_uses_20250919` to the next Messages request?

It did not, in the isolated run below. The resumed request carried the old tool results and the context-management beta, and its only context edit was `clear_thinking_20251015` with `keep: all`. Seeding `tengu_jiggly_blossom` in the local config as `on`, `off`, `shadow`, or absent did not change that edit. A signed-in GrowthBook value for the flag was not obtained.

## What was run

The executable was the pinned platform binary `@anthropic-ai/claude-agent-sdk-darwin-arm64@0.3.328`, Claude Code 2.1.328, build `2026-11-18T21:07:35Z`, git `e96a84ee7f68e91a62663957e57e2ae3c6cc1e5f`, SHA-256 `e85547190ef8cd983033ba61b17194045a6fea00035da349efeabed86badacc9`. The same bytes are in the bunx cache of `@agentclientprotocol/claude-agent-acp@0.109.0`.

Each process ran under a seatbelt profile: network only to localhost, and no read of `~/.claude`, `~/.claude.json`, the login keychains, or the Clowdy application-support directories. `HOME` and `CLAUDE_CONFIG_DIR` were fresh directories under `/tmp/clowdy-idle-probe`. `ANTHROPIC_BASE_URL` pointed at a loopback stub. `ANTHROPIC_API_KEY` was a synthetic `sk-ant-api03-` value that exists only in that process. `CLAUDE_CODE_ENTRYPOINT=sdk-ts`, which is what `@anthropic-ai/claude-agent-sdk` sets when the variable is empty. The command was `claude --bare -p` with `--model claude-sonnet-4-5`, `--output-format json`, `--permission-mode bypassPermissions`, and `--permission-prompts none`. Resume was `--resume <uuid>` in a new process, without `--session-id`.

The stub accepted `POST /v1/messages`, answered a short SSE stream (`message_start` through `message_stop`, `Connection: close`), and recorded the request. Every captured `x-api-key` matched the synthetic key. No `Authorization` header was present. The stub is not Anthropic: it does not apply context edits, and the recorded usage is the stub's constant (`input_tokens` 25, `output_tokens` 1).

The transcript was synthetic. A real seed turn against the stub produced one user line and one assistant line with `apiBlockIndex: 0` and `madeBy: "model"`. That assistant record was copied into 40 `Bash` tool calls, each with a tool result of about 8,000 characters, plus a final text assistant. Timestamps on that history sit inside a five-minute window. The resume prompt is a later user line.

## Observed requests

Worktree `HEAD` at the time of the note was `b94c5899c392455dac5219e5d94c00e980196817`. The probe script was `/tmp/clowdy-idle-probe/probe.py` and was not part of the tree. Two complete matrices were run. The first also set `DISABLE_TELEMETRY=1` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. The second omitted both. `summary.json` is the second matrix. In both, every Messages response exited 0 and the edit list was only `clear_thinking_20251015`.

Seed, second matrix: exit 0 in 0.72s. One `POST /v1/messages`, one message, `stream: true`. User-Agent `claude-cli/2.1.328 (external, sdk-ts)`. `anthropic-beta` included `context-management-2025-06-27`. Debug line: `[API REQUEST] /v1/messages source=sdk`. No `clear_tool_uses_20250919`.

Resume, second matrix, session `05be4ebe-6af7-437b-9ff9-0b4005be554b`. The stored final assistant is `2026-12-01T13:13:47.780Z` with `apiBlockIndex: 0`. The resume user line is `2026-12-01T14:28:48.083Z`. The gap is 75.0 minutes. Forty-two assistant records in the file have an integer `apiBlockIndex` (40 tool calls, the synthetic final answer, and the stub reply written after the request). The request body had 83 messages and 40 tool results. `context_management.edits` was again only the thinking edit.

The same edit list was on the other five resumes: flag `on` with a 2-minute gap, flag `off`, flag `shadow`, flag omitted, and flag `on` with 5 tool results (13 messages, 5 tool results). Each exited 0. After the `on` run, `$CLAUDE_CONFIG_DIR/.claude.json` still contained `cachedGrowthBookFeatures.tengu_jiggly_blossom = "on"` and the same key under `cachedFeatureFlags`.

The `on` resume wrote 94 telemetry events under the temp config before the export failed with `getaddrinfo ENOTFOUND api.anthropic.com`. None of the event names, and none of the decoded `additional_metadata` values, mention `jiggly` or tool-result clearing. `tengu_prompt_suggestion_init` records `source: growthbook` and `enabled: false`. Debug says `isTelemetryEnabled=false` and that the session had no first-party credential. The sandbox is what produced the `ENOTFOUND`; the binary did try to reach `api.anthropic.com` for its own telemetry.

## How the binary gates the edit

These are readings of the 2.1.328 executable, checked against the request above.

`yqt` reads `tengu_jiggly_blossom` with default `"off"`. A `fallback` source becomes mode `unknown`. The values `on` and `shadow` pass through. Every other value is `off`. `mkt` attaches `clear_tool_uses_20250919` on the first request after an idle only when the mode is `on`. `shadow` does not attach it. `unknown` returns before planning when no earlier message already has an applied clear edit.

`getEnvironmentOverrides` returns null and `readConfigOverrides` returns nothing in this build, so there is no env or settings override on this path. The disk map is `cachedGrowthBookFeatures`, then `cachedFeatureFlags` (`o2`). `tengu_jiggly_blossom` is not in the `Nr` set that skips the disk map. When GrowthBook is disabled, that map is read only if `CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF` is set and three other predicates (`BK`, `qP`, `Bn`) pass. The flag host function `DDn` ignores its argument and returns `https://api.anthropic.com/`. This probe did not set `CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF`. The identical requests across `on`, `off`, `shadow`, and absent are what that code predicts when the disk map is not the value `yqt` uses. A later run did set the variable; the process then read the disk map, and the resumed request still had no `clear_tool_uses_20250919`. See [disk cache while telemetry is off](disk-cache-predicates.md).

`Pr` classifies query source `sdk` as `main`, the same category as `repl_main_thread`. A non-interactive prompt's source is `sdk` (`h4t`). The debug line `source=sdk` matches that. The sent beta `context-management-2025-06-27` is the beta `gkt` requires; `claude-sonnet-4-5` is in the binary's model list that carries `context_management`.

The idle scan looks for a gap greater than 3,900 seconds after an assistant whose `apiBlockIndex` is a number or whose `joinedApiReply` is true, ending on a real user prompt. For query source `sdk` it does not substitute `Date.now()`; the gap has to be between records it already has. The resume request had that shape: `apiBlockIndex: 0` on the older assistant, then a user message 75 minutes later, and that user message was inside the 83-message body. The count gate wants more than about 30 clearable tool uses (`minTriggerToolUses` 27 and `triggerToolUsesBelowCount` 3) and sends `clear_at_least` of 20,000 tokens. The 40-result transcript is past the count gate. The 5-result transcript is not, and it also sent no clear edit, which does not separate the two.

`--bare` sets `CLAUDE_CODE_SIMPLE`. In the planner region the only `lr()` call chooses whether tool *inputs* may be cleared. It does not wrap `sYn`'s decision to return the edit.

## What this does not say

Clowdy's registry sets `CLAUDE_CODE_EXECUTABLE` to the `claude` it finds. On this machine that file is `/Users/bionic/.local/share/claude/versions/2.1.312`, SHA-256 `6b5ec691195e551b02c41df9f7d723f4ea61eaa03c2df90acefe3736f1aeb620`. It contains `tengu_jiggly_blossom`, `clear_tool_uses_20250919`, and `minIdleSeconds:3900`. It was not executed. The probe ran the pinned 2.1.328 binary directly. A Clowdy turn would spawn 2.1.312 through the ACP adapter, with the adapter's `query()` options, not `--bare`.

The run never showed mode `on`. A remote payload of `on` for a signed-in account could still take the attach path the binary contains. Getting that payload means contacting Anthropic with the account credential. This probe did not do that, and it did not read the account's config. The wall clock was not 75 minutes: the gap is timestamps written into a disposable transcript. The stub cannot show a later token saving, because it never received the edit.
