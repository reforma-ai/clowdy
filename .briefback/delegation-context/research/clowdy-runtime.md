# Clowdy startup context

## What a thread receives

`apps/daemon/src/runs/threads.ts` resolves model, effort and role, creates a child chat and sends its separate brief. The parent chat transcript is not copied. The delegated role's instructions and denied tools are saved in a private `DelegationSnapshot` (`apps/daemon/src/db/appSettings.ts`); nested delegation unions restrictions. Workflow workers also receive a saved selection and role information (`apps/daemon/src/workflows/workers.ts`, `context.ts`, `runner.ts`). This persistence matters on restart: a lighter launch profile would also need stable scope and inheritance, including resume and fork.

`apps/daemon/src/runs/driver.ts`, `surroundings()`, builds engine start options for every session:

1. Project facts, directories, terminal logs, worktree and thread/worker frame (`runs/prompts.ts`, `systemPrompt()`).
2. Flags for disabled Clowdy/provider workflows, role instructions, denied-tool warnings and available role descriptions.
3. `skillPrompt()` reads the complete Clowdy `orchestrate` and `thread` skills for threads. In revision `fa52415ef`, `wc -c packages/system-skills/skills/{orchestrate,thread}/SKILL.md` reports 20,640 and 7,140 bytes respectively, 27,780 bytes combined. Frontmatter is stripped, so these are raw source sizes and not exact injected sizes. Actual token counts depend on the model tokenizer. Workers already omit both skill bodies and use the smaller worker frame. Necessary coordination and reporting behavior must survive any reduction.
4. Computer-use routing is conditional on the relevant CLI being registered. It directs the agent to a file rather than injecting the whole computer-use skill.

`runs/prompts.ts` also has first-message framing; task references and the actual brief are part of the thread's input. Parent transcript is not an inherent source of the initial footprint. A role that cannot spawn further agents still receives the full role catalog and general delegation guidance today; these are candidates for relevance filtering, without dropping permission instructions.

## Tool delivery is already fairly lean

- `runs/tools.ts` builds all tools, then filters snapshot-denied Clowdy tools. `engine/acp/bridge.ts`, `ToolBridge.register()`, creates an MCP server descriptor only if at least one registered tool lacks `cli`. Only these non-CLI tools appear in the MCP tools list. The authentication and registered-tool checks protect both the MCP and CLI paths; removing a tool from the registration removes the callable path, not just its presentation.
- Task tools use the CLI by default. A custom agent can request the MCP task channel when shell access does not work. Tasks, threads, coordination, Git attribution and most other commands normally do not put all their JSON schemas into the initial model tool list. Do not turn off these CLI tools solely expecting large schema savings; there may be almost none.
- Threads do not get `ask_user`; structured workflow workers retain `workflow_result`. Keep necessary bridge functions and their instructions even for a smaller profile. Browser and computer-tool availability follows actual environment and settings.
- The provider receives `mcpServers` containing only the Clowdy MCP descriptor if one is necessary (`engine/acp/v1.ts:319`, `v2.ts:80`). An empty list does not instruct the provider to exclude its own independently configured MCP servers.

## Session boundary

`engine/acp/catalog.ts` describes provider-specific capabilities. `registry.ts`, `appliedSettings()` and `permissionPlan()`, merges global provider options, user settings and selected permission preset. `engine/acp/session.ts` starts the resulting process; its `withNativeToolDeny()` adds native-tool denials for supported providers, and refuses an unsupported explicit restriction. Today only Claude supplies this hook. A run on another provider does not inherit Claude's provider-specific denial, as stated in `driver.ts`.

The common launch machinery forwards Clowdy instructions via ACP append where supported, Antigravity's private system prompt metadata, OpenCode's per-process instruction file, or a first-message preface otherwise (`v1.ts`, `v2.ts`, `session.ts`). The recipient provider still assembles its own native prompt, tool schemas, skills and file instructions. No ACP-wide tool/skill inventory or selector is currently implemented in Clowdy.

Context options must not rewrite the user's configuration, broaden permission rules, or omit settings carrying policy. Make reduced exposure an additive restriction; preserve global denies and approvals, and test the actual provider behavior, including resume, fork and structured result delivery. The native tool switches are not filesystem containment. The current permissions are independent of tool exposure, and the lightweight option must have the same distinction.

## Measuring a genuinely smaller initial context

The user's reported 50k is a useful symptom, not an observed baseline here. Use a paired measurement and avoid comparing different models or contexts:

- On an isolated test project and disposable daemon, use the same provider executable/adapter version, model ID, reasoning effort, working directory, project instructions, role, agent settings and request. Keep the approved permission preset unchanged. Avoid attachments, history, linked tasks, tool calls, subagents, auto-title requests where possible, and enabled suggestions that spend extra requests.
- Create a fresh thread with a short deterministic instruction (e.g. respond with OK without tools). Record earliest valid context report and the first model request's input tokens, where possible. Record end-of-turn context separately; it contains the answer and may include provider-specific accounting. Repeat with one variable changed at a time: minimal Clowdy frame, optional skills, optional external MCP, native tool schema reduction. Include a representative useful task afterward to ensure the agent still works.
- `engine/acp/mapper-core.ts`, `Gauges.update()`, converts valid provider `usage_update` to context events. `runs/driver.ts` stores readings with `runs.setContext`; `runs/service.ts` accumulates `Run.usage`, while `Run.context` is the most recent estimate. `mapper-core.ts`, `usageEvent()` (token counters), includes cached tokens in input. The UI ring (`apps/desktop/src/renderer/features/chats/contextUsage.ts`) rounds the filled percentage and displays estimated used/size; it is not a direct bill or a token attribution report. A provider may omit usage, report a stale reading, or report only the final context. Missing usage must be recorded as unknown, not zero.
- For provider-level diagnostics: Codex adapter `dist/index.js`, `thread/tokenUsage/updated` handler, reports previous request token usage and context; use adapter events/first request. Claude Agent SDK context-usage APIs and system initialization tool inventory can help explain which categories changed if available in the installed executable; inventory alone is not a token measurement. Grok's official docs provide context/inspection surfaces; check whether accessible over the current ACP adapter. For others, use actual ACP context/usage if available or a sanctioned stand-in endpoint with synthetic data to inspect model request shape; do not log private prompts or credentials. A stand-in endpoint doesn't prove hosted token accounting.
- Record model-visible tool count and aggregate serialized schema sizes, counts of skill catalog entries, prompt bytes, and provider-reported token counts. The first three are diagnostic, not substitutes for measured token savings. Control for cold versus cached prompts: cache savings affect billing/latency, while cached prompt content still occupies the context. If a provider uses deferred discovery, note both initial and after-first-discovery cost.
- Verify a removed tool is absent from the actual model request or discoverable only on demand according to the intended behavior, and that existing restrictions and approvals still apply. A UI switch or slash-command list alone is insufficient.

## Relevant files

- `apps/daemon/src/runs/threads.ts`, `driver.ts`, `prompts.ts`, `tools.ts` — selection, environment and prompt composition.
- `apps/daemon/src/db/appSettings.ts` — persistent role scope.
- `apps/daemon/src/engine/acp/{catalog,registry,session,v1,v2,bridge,mapper-core}.ts` — provider capabilities, process delivery, tool registration and usage events.
- `packages/protocol/src/{commands,domain}.ts` — role settings and run context.
- `apps/daemon/test/{threads,workflow-workers,acp-session,acp-registry,acp-layers}.test.ts` — fixture coverage for snapshots, adapter meta and context handling.
- `packages/system-skills/skills/{orchestrate,thread}/SKILL.md` — the eager source text.

No measurements against a live provider were run for this research.
