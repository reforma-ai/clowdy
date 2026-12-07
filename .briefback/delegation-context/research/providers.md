# Provider controls for lightweight threads

## Evidence and capability matrix

All code references use revision `fa52415ef`. Vendor pages were checked on 2026-12-07. "Pin" means the installed adapter source was read; "documented" means the official provider documentation describes the facility, not that Clowdy has integrated or tested the facility in ACP. The actual agent executable may be externally installed and newer or older than the adapter.

| Provider | Current Clowdy integration | Native tool exposure | External MCP / skill context | Readiness |
| --- | --- | --- | --- | --- |
| Codex | ACP v2, `@agentclientprotocol/codex-acp@2.8.0`, `CODEX_CONFIG` override | Native subagent feature switch; no general per-role native tool filter in Clowdy | MCP per-server/filter/exposure, skill catalog budget/disable, app/plugin settings in exact 0.166.0 schema | Strong source evidence; model-facing/context and config precedence measurements required |
| Claude Code | ACP v2, `@agentclientprotocol/claude-agent-acp@0.109.0` | Existing per-role bare-name tool denials; SDK native tool allowlist also reaches session | Strict MCP list, deferred tool search; skills separate from MCP and settings sources | Strong source evidence; real session unverified |
| GitHub Copilot CLI | `copilot --acp` | Documented available/excluded tool flags separate from permission flags | Disable specific MCP/built-in servers; disabledSkills configuration | Promising; test installed binary ACP flag handling and session scope |
| OpenCode | `opencode acp`, per-process JSON env | Agent/tool permission and selection configuration differs by major version | MCP server switches; skill configuration; preserve instructions and policy files | Promising; verify 1.x vs 2.x and actual schema removal |
| Cursor | `cursor-agent acp` | No verified Clowdy per-role native filter | CLI offers MCP enable/disable; no verified ACP equivalent | Unknown per-session controls |
| Pi | `pi-acp@0.0.35` launches user's Pi | Pi CLI documents precise tool selection, but pinned adapter doesn't forward arbitrary arguments | CLI documents skill/MCP selection and deferred discovery; bridge compatibility not established | Adapter gap; do not advertise controls yet |
| Grok Build | `grok agent stdio` | Provider docs expose agent definitions/tool sets and native subagent feature | MCP filtering, discovery, custom agent overlays; inherited MCP differs for native children | Inspect installed version and ACP startup API before selecting controls |
| Hermes | `hermes acp` | Official ACP toolsets configuration | ACP-specific toolset/MCP selection; injected client servers separate | Documented for platform config, not per-role override yet |
| Kimi Code | `kimi acp` | No verified per-role native allowlist in current adapter | Provider MCP config and optional skill sources; CLI vs ACP differences | Unknown per-session controls |
| Antigravity | `agy acp --process-per-session` | Custom agents have tool allowlists in current vendor docs | Server filters, optional skills and plugins; no verified ACP role override | Unknown per-session controls |
| omp | `omp acp` | Documented CLI tool selectors | Documented skill selectors; editor MCP separately configured | Promising; confirm ACP flag and permission preservation |

For a strict limitation, distinguish "absent from the initial model request," "discoverable later," and "not callable." A provider may support one but not the others.

## Codex: strongest generic configuration route

`apps/daemon/src/providers/codex/index.ts` folds provider setting effects into JSON `CODEX_CONFIG` in the launched process. Memory is explicitly off by default; global native subagent switch writes feature settings. Existing permission modes are separate and must remain untouched.

Local adapter source (read at `~/.bun/install/cache/@agentclientprotocol/codex-acp@2.8.0@@@1/dist/index.js`):

- `createSessionConfig` (around 44748) applies override config, combines it with project roots, reads effective configuration, and adds ACP-requested MCP server entries. If no server is requested, it still returns merged config. It may skip ACP entries conflicting with existing server names depending on adapter configuration. Merely omitting Clowdy MCP from ACP does not remove the provider's configured MCP.
- `disableUnsupportedSkills` (43855) adds a final disabled-skill rule for the adapter's unsupported built-in skill. `refreshSkills` (44844) also supplies extra skill roots from additional project directories. This is real adapter behavior, not a UI-only list.
- The adapter README documents `CODEX_CONFIG` as per-session override JSON. Config must preserve existing settings/permission data and the injected Clowdy server where required. New context preferences would need deliberate merging rather than a shallow overwrite of raw config or a user's home replacement.
- Vendor's exact [Codex 0.166.0 config schema](https://raw.githubusercontent.com/openai/codex/rust-v0.166.0/codex-rs/core/config.schema.json) confirms skill catalog inclusion/budget, individual skill enable rules, MCP server enable state, tool allow/deny lists, connector filters, and per-surface omissions. [Current configuration reference](https://developers.openai.com/codex/config-reference) distinguishes direct model exposure from deferred discovery and disabled tools. A selective reduction of optional context is possible without changing approval or sandbox settings.
- Native tools remain provider/model feature dependent. There is no demonstrated universal allowlist for Codex native tools in Clowdy. Do not infer that MCP filtering affects built-in shell/edit/agent tools. Project instruction byte limits exist, but reducing mandatory instructions or trust settings can change what the agent knows about required workflow and policy; keep those intact.
- The schema is applicable to the adapter's nominal Codex pin; Clowdy sends a discovered executable via `CODEX_PATH`, so version compatibility remains an explicit runtime check.

## Claude: best native list control today

`apps/daemon/src/providers/claude/index.ts` maps global settings and role restrictions to `_meta.claudeCode.options`. Existing global switches control auto-memory, claude.ai connectors, Chrome, native workflows and subagents. `foldToolRules()` joins global and role denials; permission rules are folded separately. Current role settings expose a finite set of tool groups, not every native tool.

Local pin `~/.bun/install/cache/@agentclientprotocol/claude-agent-acp@0.109.0@@@1/dist/v2/agent.js`, `openQuery` around 913–961:

- SDK options default to user/project/local settings sources, then merge client options, ACP/request-provided MCP servers, the permission mode/callback, and final native tool selection. Client `tools` selects native tools; bare-name `disallowedTools` joins the adapter's own exclusions.
- The current [Agent SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript) distinguishes a native allowlist and explicit tool removal from `allowedTools`, which is an auto-approval mechanism. Do not use auto-approval to select context. It also documents `strictMcpConfig`, which confines MCP loading to the supplied list, and [tool search](https://code.claude.com/docs/en/agent-sdk/tool-search), which can defer tool schemas. Confirm supported fields in the exact SDK/CLI version before use.
- Settings sources also load permission rules, hooks and project instructions. Removing those sources wholesale is not an appropriate context optimization. Managed policy remains independently governed; test that any selective optional-MCP reduction does not lose user/admin restrictions, that the Clowdy bridge is retained, and that private MCP/skills selected by the user are available when needed.
- New, load/resume, fork and Claude's retained in-process sessions need separate verification. Existing role denial fixture coverage does not demonstrate actual live model schema removal. Vendor SDK usage/context and initial tool inventory may be useful diagnostics.

## Other configurable providers

### Copilot

`apps/daemon/src/providers/copilot.ts` starts the installed CLI and separately sets the ACP permission policy. [GitHub's tool control guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools) documents model-visible availability and exclusion flags, distinct from tool permission flags. The [CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) includes per-run MCP server disable options and a built-in MCP disable switch. The [configuration reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference) describes per-skill disabled state and retrieval settings. These are good candidates for actual per-launch tests, without changing the permission mode or mutating shared settings. Do not assume a custom agent profile intended for Copilot's cloud/CLI UX maps to Clowdy ACP.

### OpenCode

`apps/daemon/src/providers/opencode.ts`, `openCodeInstructionsEnv()`, merges a JSON environment overlay with existing instructions. Its permission configuration explicitly covers both OpenCode 1.x and 2.x without widening the built-in read-only agent. This existing merging path is useful, but a context-reduction setting must preserve that overlay and any policy. Current [MCP docs](https://opencode.ai/docs/mcp-servers/) describe server disabling and context cost; v2 uses `mcp.servers` and a disabled flag, whereas 1.x has another config shape. [Tool docs](https://opencode.ai/docs/tools/) and [permissions docs](https://opencode.ai/docs/permissions/) describe availability and access policies; verify that the selected mechanism actually removes schemas from outbound model calls, rather than merely denies calls. Do not use a uniform JSON spelling across major versions without fixtures and a runtime check.

### Pi

`apps/daemon/src/providers/pi.ts` selects `pi-acp@0.0.35`, passing the discovered Pi executable via `PI_ACP_PI_COMMAND`. In the cached adapter `dist/index.js`, `PiRpcProcess.spawn` (129–138) launches with fixed RPC/no-theme arguments and optional session path; the adapter has no observed general role-argument forwarding. It carries MCP descriptors in session objects, but Clowdy records no structured-result or question-card support for Pi. The current [Pi CLI reference](https://github.com/earendil-works/pi/blob/stable/packages/coding-agent/docs/cli.md) documents ordinary tool selection/exclusion, optional skills, MCP selection/deferred search. Availability can be selective across native and MCP tools. A wrapper/adapter change or supported per-process config would need explicit tests. Do not disable all extensions: extensions may implement workflow, approvals, or policy. Pi's base agent is deliberately small; optional package inventory is important for real startup footprint.

### Hermes

`apps/daemon/src/providers/hermes.ts` starts `hermes acp`. Vendor [ACP integration docs](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) describe an ACP-specific toolset, disabled toolsets and MCP selection in its config; client-supplied MCP is added separately. This gives a plausible reduced toolset mechanism, but the documented config is shared/platform-level, not a demonstrated per-role per-process override. [Slash command docs](https://hermes-agent.nousresearch.com/docs/reference/slash-commands) differentiate removal from mere listing, including session resets on tool changes. Need prove configuration isolation and unchanged policy, and apply a reduction before the first request. No live check.

### Grok Build

`apps/daemon/src/providers/grok/index.ts` starts `grok agent stdio`. The official [configuration reference](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md) and [agent/subagent reference](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/16-subagents.md) distinguish runtime feature switches, optional MCP filters, tool discovery, and custom agents. The [ACP agent-mode guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md) documents stdio use. Native subagent MCP inheritance is not the same as the startup of a separate Clowdy thread. Confirm which agent selection/config options apply to Clowdy's installed binary/process and how the provider's existing permissions survive. Do not claim tool schema savings from the documented switches until measured; some MCP tools may already be deferred.

### Cursor, Kimi, Antigravity and omp

- Cursor: `providers/cursor/index.ts` starts ACP and isolates provider config/history via `CURSOR_CONFIG_DIR` on macOS, verified historically for login continuity. Existing isolation is for provider session/model persistence, not a role-specific clean home. Cursor's [January CLI release notes](https://cursor.com/changelog/cli-jan-08-2026) document interactive MCP toggles; no verified per-role ACP native/tool/skill filtering. Check actual session capabilities before exposing a UI switch.
- Kimi: `providers/kimi.ts` starts `kimi acp` and keeps its explicit permission-mode mapping. Current official [CLI reference](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-command.md), [MCP config](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/customization/mcp.md) and [skills](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/customization/skills.md) describe optional skills, project/user MCP filtering, and tool discovery timing. ACP flags/config behavior has not been verified in the installed 2.x executable; current upstream docs are not proof of per-role startup selection. Avoid conflating the older Python Kimi CLI and current Kimi Code implementation.
- Antigravity: `providers/antigravity.ts` uses a private ACP append-system-prompt field and launches one process per session. [Google's MCP reference](https://antigravity.google/docs/mcp/) and [plugin reference](https://antigravity.google/docs/cli/plugins/) describe user/workspace MCP filtering, discovery and custom-agent tool lists. They do not prove that Clowdy can select those options for each ACP role. Agent permissions and project rules remain independent.
- omp: `providers/omp.ts` launches a binary with `acp`; [CLI reference](https://omp.sh/docs/cli) documents configurable tools and skill filtering, [ACP guide](https://omp.sh/docs/acp) describes editor-supplied MCP. Some broad minimal launch options also suppress extensions, memory and context sources; do not use those if required policy or instructions would be lost. Confirm narrower selectors in the installed ACP process and ensure client-supplied Clowdy tools still work.

## What is portable

[ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) sends client MCP servers and announces provider-specific capabilities/configuration. Clowdy does not control all provider tools or discovered skills through that common path. Centralize the intent of optional context reduction, but route supported pieces through provider-specific capabilities and preserve existing permission settings. An unsupported provider should be truthful about the unavailable optimization; it must never silently weaken a promised access restriction.

The code/source/doc audit did not run provider processes, change settings, inspect private account configuration, or measure context tokens. Before enabling any provider-specific option for general use, check exact executable versions, model-visible schema omission, initial context and successful resumed workflows, forks, and required permissions.
