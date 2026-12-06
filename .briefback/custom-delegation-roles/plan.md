# Configurable delegation roles

**Goal:** Add user-defined profiles while preserving built-in pools and Default inheritance.

**Approach:** Keep existing model-pool fields for built-ins; store optional profile metadata and custom pools under profiles. Snapshot the resolved profile privately per delegated chat, and in the workflow call selection for restart replay. Old calls without instructions keep their existing replay key. The new selection adds instructions to the replay key when present.

**Decisions:** Stable IDs do not change with labels. Default is a fallback profile. A role's instructions are independent of inherited or explicitly overridden models. Only names and descriptions enter the dynamic role catalog. Settings changes apply to future launches; existing thread snapshots remain immutable. Role tool restrictions are a separate stage (CLO-626), not part of this implementation.

## Stage 1 — Profile schema, resolution, snapshots and worker prompt

- [x] Complete
  - [x] Legacy model pools remain readable without rewriting settings
  - [x] Custom profiles resolve by ID; unknown role fails
  - [x] Delegated chat snapshot holds its instructions across settings edits
  - [x] Workflow selection includes profile instructions, with replay keys unchanged for old calls
  - [x] Parent review and commit — 0d5960398

## Stage 2 — Delegation settings

- [x] Complete
  - [x] Role rows retain the existing model selector and limits
  - [x] Custom role creation, editing and confirmed deletion; built-ins permanent
  - [x] Parent review and commit — 0d5960398

**Verification:** Focused schema, thread, CLI, workflow and settings tests; affected types and lint. No app launch. Parent owns commit.

**Review and checks:** Independent review fixed unreadable catalog fallback; daemon 286 passing, protocol 52, desktop settings 13; scoped lint and daemon/protocol types pass. Desktop typecheck has unrelated failures. Live UI/provider behavior was not checked.

## Stage 3 — Role tool restrictions (CLO-626)

- [x] Complete
  - [x] Profiles take `deny: { categories, tools }` over Clowdy's own tools (`DELEGATION_TOOL_CATEGORIES`); absent means unrestricted
  - [x] The chat snapshot holds the union of the role's denial and every ancestor's, for threads and workflow workers; stored call selections keep the profile for reruns
  - [x] `toolsFor` leaves denied tools out of the session, so the bridge neither lists nor calls them (CLI and MCP)
  - [x] Edit role panel offers category and per-tool checkboxes
  - [x] Parent review and commit — 565f905ac

**Limits:** Provider-native tools (shell, file edits, web, Claude sub-agents) are not restricted by roles; the agent's shell can still reach anything the user's permissions allow. Not a sandbox boundary. `workflow_result` and `ask_user` are not deniable. A promoted thread keeps its denial.

**Review and checks:** Independent review passed; daemon 364, protocol 191, settings 14 tests pass. Scoped lint and daemon/protocol types pass. Two unrelated browser/CLI tests and desktop types fail; live providers and UI not checked.

## Stage 4 — Claude Code native tool denial (CLO-627)

- [x] Complete
  - [x] Profiles take `deny.claude`: groups of Claude Code's own tools (`CLAUDE_NATIVE_TOOL_CATEGORIES`: shell `Bash PowerShell Monitor`, file edits `Edit Write NotebookEdit MultiEdit`, web `WebFetch WebSearch`, sub-agents `Agent Task ListAgents`); unknown groups fail validation
  - [x] The snapshot union (`mergeToolDeny`) carries `claude` down threads, nested threads and workflow workers, and in stored call selections
  - [x] The driver passes `nativeToolDeny` only for runs on Claude Code; the ACP session joins it to `_meta.claudeCode.options.disallowedTools` through the provider's `denyNativeTools` (the same union as settings), for new, resumed and forked sessions; a denial for another agent, or an agent without the hook, is refused before the session opens; an unknown group in a snapshot fails the turn
  - [x] Edit role panel has a separate Claude Code section that says other agents are not restricted, that it is not a sandbox, and that denying the shell removes the `clowdy` command
  - [x] Parent review and commit — e0998b7fc

**Evidence for the mechanism:** read, not run live, in the pinned `@agentclientprotocol/claude-agent-acp@0.109.0`: `dist/v2/agent.js` `openQuery` (used by new, resume and fork) passes `client.disallowedTools` from `_meta.claudeCode.options` into the SDK `query` options; bundled `@anthropic-ai/claude-agent-sdk@0.3.328` `sdk.d.ts` documents `disallowedTools` as removed from the model's context and unusable "even if they would otherwise be allowed". Tool names from its `sdk-tools.d.ts`; `PowerShell` and `MultiEdit` appear in the bundled Claude binary.

**Limits:** Not verified against a live Claude Code session (no real sessions were run). Whether Claude's own sub-agents inherit the denial is not verified. Not a sandbox: an allowed shell can still edit files and reach the network, MCP tools (claude.ai connectors, Chrome) are not covered, and denying the shell takes away the `clowdy` command (MCP-only `workflow_result` stays). Codex and other agents have no equivalent channel, so their native tools are unrestricted and their sessions are told nothing. A user fork of a chat now copies the role snapshot, retaining both Clowdy and Claude tool denials.

**Checks:** daemon `threads`, `acp-session`, `acp-registry`, `acp-fork`, `workflow-workers`, `acp-layers` — 591 pass, 11 skip, 0 fail (exit 0); protocol 192 pass (exit 0); desktop settings 15 pass (exit 0); Biome on touched files exit 0; daemon and protocol typecheck exit 0; desktop typecheck exit 1 on two unrelated files (`BrowserViewport.tsx`, `Link.tsx`).

**Independent review:** Fixed loss of the delegated role snapshot on chat fork. Targeted fork resume regression passed; five-file daemon fixture suite 564 pass, 11 skip, exit 0. Daemon typecheck after the fork fix exit 0. No live provider or visible UI checks.
