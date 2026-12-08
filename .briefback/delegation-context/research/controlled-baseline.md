# Controlled delegated-thread context baseline

Task: `CLO-631`  
Revision: `fa52415ef`, macOS, 2026-12-07.

## Measured result

A demand-loaded Clowdy skill frame reduced the first no-tool turn's reported context by approximately 6,200 to 8,600 tokens across all four providers in this probe. Suppressing the Codex optional skill catalog presentation saved another 5,280 reported input tokens. Neither figure explains all of a live thread's initial context: the remaining footprint includes the provider's own prompt, default tools, optional extensions and user instructions.

| Provider | Full first-turn input | Thin first-turn input | Input saved | Full reported context | Thin reported context | Context saved |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Codex | 28,076 | 21,914 | 6,162 (21.9%) | 28,235 | 21,940 | 6,295 |
| Claude Code | 30,912 | 22,277 | 8,635 (27.9%) | 30,916 | 22,281 | 8,635 |
| Copilot CLI | 44,985 | 32,661 | 12,324 (27.4%) | 23,152 | 16,990 | 6,162 |
| Antigravity | 17,561 | 11,254 | 6,307 (35.9%) | 17,604 | 11,334 | 6,270 |

All eight turns returned exactly `OK` and produced no tool or approval events; probe process exit 0. One provider's input metric can include multiple model requests or different accounting, notably Copilot's approximately twice-context input reading. Compare each provider against itself. The table's context figures are each turn's final nonzero provider report, which is directly comparable to the context ring. Antigravity also emitted an initial placeholder of zero, before model work; that is not its actual initial prompt size.

The reported context window was unchanged within each pair: Codex 258,400; Claude 1,000,000; Copilot 272,000; Antigravity 1,048,576. These values and token counts come from the live provider adapter's engine events, not a locally estimated tokenizer.

## Method

The experimental harness imported the candidate worktree's actual `AcpEngine`, `AgentRegistry`, `ToolBridge`, `systemPrompt()` and `skillPrompt()`; it used a synthetic single-folder project, a parent chat identity, and the default built-in role catalog. The same 84-byte first message asked only for `OK` and no tools. Source text was generated as follows:

| Clowdy frame | Full | Thin |
| --- | ---: | ---: |
| Whole generated standing instruction (UTF-8 bytes) | 31,144 | 3,848 |
| Skill portion (UTF-8 bytes) | 27,651 | 355 |
| Difference | | 27,296 |

The full frame used the real eager skill bodies. Thin retained the common project/delegation frame, role descriptions and a pointer to read relevant entry/thread skills when the assignment requires them, instead of prepending the bodies. It did not remove provider-managed user/project instructions or policy settings. The probe omitted custom role instructions, real worktree facts, linked tasks, attachments and Clowdy tool registrations; the same omissions apply to both variants. It deliberately used the engine boundary rather than creating a real daemon chat, so it is a representative scratch baseline, not a direct measurement of the user's reported 50k live thread.

The installed binaries, verified with `--version`, were Codex CLI 0.174.0, Claude Code 2.1.335, Copilot CLI 1.0.122 and Antigravity 1.5.25. Clowdy's package adapters were Codex ACP 2.8.0 and Claude ACP 0.109.0. All sessions used their provider's default model and effort; explicit model IDs and effort values were not captured. Model window sizes stayed equal within each pair. Native tool settings and the scratch registry's `ask` permission preset stayed constant; no approval was granted. Native suggestion requests were disabled and a fixed session title supplied where supported. Each pair ran sequentially in fresh sessions; four provider pairs ran concurrently. No history was fed into the probe.

Harness command: `bun /tmp/clowdy-context-probe-631/probe.ts codex claude copilot antigravity` (exit 0). Scratch registry and project lived exclusively in that directory. No app or live daemon was started, restarted or modified; no live database, registry, provider config or credentials were copied or manually edited. The agent executables used their existing authentication and user-config mechanisms, and may maintain their normal provider session history/caches. Only numeric summaries and success booleans were printed or saved, with no tool names, account details or raw conversation logs. Exact harness and numeric JSON files remain in that scratch directory for local reproduction.

## Additional controls: separate optional provider context

These are additional fresh sessions using the same thin frame; they differ only in the named condition at the scratch registry/model configuration boundary. The normal provider settings, sandbox and permissions were retained (no global settings changes, no approvals). The candidate registry was checked to contain the added option before launch. Each condition returned `OK` with zero tool or approval events.

| Provider / condition | Input | Delta from thin | Final context | Delta from thin |
| --- | ---: | ---: | ---: | ---: |
| Codex thin baseline | 21,914 | — | 21,940 | — |
| Codex + suppress automatic skills catalog instructions | 16,634 | −5,280 | 16,731 | −5,209 |
| Codex + suppress catalog + always defer MCP direct exposure | 16,690 | −5,224 | 16,878 | −5,062 |
| Claude thin baseline | 22,277 | — | 22,281 | — |
| Claude + strict MCP config (empty client MCP list) | 20,947 | −1,330 | 20,951 | −1,330 |

- Codex: `skills.include_instructions=false` added to the existing `CODEX_CONFIG` JSON in the scratch registry. The exact [installed 0.174.0 schema](https://raw.githubusercontent.com/openai/codex/rust-v0.174.0/codex-rs/core/config.schema.json) includes both this setting and `features.tool_search_always_defer_mcp_tools`. The latter was then added without enabling tool search, editing MCP connection settings, or changing existing permissions. This did not show further improvement (input +56, final context +147 relative to catalog suppression alone). Different native MCP connection readiness makes the comparison less clean; fail to infer an exact per-tool saving. No model request payload or actual direct/deferred catalog was captured.
- Claude: `strictMcpConfig:true` added to the provider's cloned session metadata in a scratch registry; settings sources and the permission mode/callback remain in place. [Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript) documents this selective MCP configuration behavior. Here there was no Clowdy MCP server requested. A real structured workflow still needs its result tool; strict MCP configuration must preserve intended required servers. The observed delta is not a demonstrated exclusive attribution to MCP, because the baseline MCP status response was not interpretable.

Commands: `bun .../controls.ts optional codex claude` and `bun .../controls.ts defer codex`, each exit 0. The optional and defer options were only in the scratch launch/config layer; no provider-global configuration files were changed.

### MCP inventory observations

Before the corresponding model probes, separate fresh diagnostic sessions sent the adapters' read-only `/mcp` command. Each completed with no positive input-usage report. The diagnostics retained only counts and parsing status: no server names, configuration, URLs or raw status output.

| Provider / condition | Configured servers | Connected servers | Discovered tools |
| --- | ---: | ---: | ---: |
| Codex normal full/thin configuration (separate read) | 10 | 6 | 516 |
| Codex + suppress skill catalog | 10 | 6 | 516 |
| Codex + suppress catalog + defer exposure | 10 | 5 | 429 |
| Claude normal configuration | Unknown | Unknown | Unknown |
| Claude strict empty MCP list | 0 reported | 0 reported | 0 reported |
| Copilot / Antigravity | Unknown in ACP model session | Unknown | Unknown |

The Claude strict diagnostic contained the adapter's no-configured-servers phrase; two baseline status attempts returned without token use but lacked an interpretable count summary. It is incorrect to treat those as zero. Copilot's read-only CLI configuration inventory had 27 entries across three source containers (13, 6, 8, possibly overlapping), exit 0, but that does not establish what the ACP session connected or what the model saw. No verified read-only Antigravity ACP inventory was available.

Codex's hundreds of discovered MCP tools do not imply hundreds of fully expanded schemas in the initial model request. Discovery/exposure policy can keep many deferred. The no-improvement deferral comparison is not proof that exposure can never save tokens; one connected server and 87 known tools changed readiness between the separate diagnostics. None of these counts establishes exact model-visible tool inventory.

## Additional control: project guide overhead

Added a 3,373-byte benign synthetic project guide in the same scratch directory, then used the thin frame with original provider settings (not the optional controls). The guide was an ordinary coding/test/documentation conventions text. It did not remove or replace any existing provider, project or managed policy. Only the respective scratch file `AGENTS.md` (Codex) or `CLAUDE.md` (Claude) was present during each check, and each was removed after the probe. No actual project files were read or changed.

| Provider | Input without scratch guide | Input with guide | Added input | Final context increase |
| --- | ---: | ---: | ---: | ---: |
| Codex | 21,914 | 22,526 | 612 | 602 |
| Claude | 22,277 | 23,275 | 998 | 998 |

Both answered `OK`, zero tools/approvals. Commands: `bun .../controls.ts project-codex codex` and `bun .../controls.ts project-claude claude`; both model probes completed successfully. The first outer shell wrapper stopped after completed Codex because its attempt to write zsh's read-only `status` variable exited 1; the remaining Claude probe was run separately with exit 0 and the temporary guide cleaned up. Provider context deltas are observational, not exact tokenizer counts for this file. Do not extrapolate linearly to a real repository with multiple guides, skill roots, and plugins.

## Implications and limits

- The direct, shared change to how Clowdy delivers optional delegation skill bodies produced measured savings on every tested provider.
- Codex catalog suppression was the second largest measured reduction here, while leaving MCP inventory unchanged in the diagnostic. It intentionally drops automatic skill catalog guidance; do not enable by default for work needing those skills without a demand-loading route and a representative task check.
- Claude selective strict MCP yielded a smaller observed reduction; preserve required MCP and all existing policy. The baseline server count and exact model-facing schemas remain unknown.
- Codex direct MCP deferral flag did not improve observed context on this account/model and should not be treated as an established optimization.
- Project instructions have an observable cost even in a trivial task. Keep mandatory instructions and policy in every real role, and measure only optional material separately.
- A lightweight role still needs to succeed on representative real assignments. These probes demonstrate the overhead of a no-tool turn and do not establish kept functionality, permission enforcement under a real tool call, deferred discovery, resume, fork, or nesting. They also do not show billing savings; cached input may be charged differently while still occupying the window.
- No production changes, live app/daemon data modifications or commits were made. The remaining provider-specific capability research is in [providers.md](providers.md).
