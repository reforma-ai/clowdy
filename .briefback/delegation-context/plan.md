# Delegation context

**Goal:** Reduce unnecessary startup context in Clowdy chats and make provider exposure independently configurable for delegation roles.
**Tasks:** CLO-632
**Approach:** Replace eager skill bodies with a compact bootstrap, then extend existing role settings and provider-specific launch overrides.

**Decisions**
- Normal chats and threads receive skill descriptions and exact file paths, not entire skill bodies; retain mandatory bootstrap and role rules.
- Provider skill catalog inclusion, MCP connections, and native tool exposure are separate role settings, with inherited provider defaults unless explicitly configured.
- Correction (2026-12-07): a role has exactly two provider-independent switches, skill list and optional MCP servers, saved as `contextPolicy` (false-only flags). Each applies on every agent that declares the part (Claude Code and Codex today) and is skipped elsewhere without refusing the turn. Per-agent `context` from earlier saves stays readable and applied until the role's matching switch is used, which clears that part. Nested roles merge both and only narrow.
- Support only provider/session controls whose behavior can be validated. Preserve permissions, hooks, managed policy and required Clowdy tools. Unsupported controls must be clearly identified.
- Do not force Codex MCP deferral by default: the controlled experiment did not show a saving.

## Stage 1 — Demand-loaded Clowdy skills

**Tasks:** CLO-633
**Depends on:** None.
- [x] Complete
- [x] Normal and child chat bootstrap references the appropriate entry skills without embedding their bodies.
- [x] Focused prompt regression checks and representative skill-loading behavior (normal approval flow).

**Read:** research/clowdy-runtime.md, research/controlled-baseline.md.
**Files:** apps/daemon/src/runs/prompts.ts — skillPrompt and entry framing; apps/daemon/src/runs/driver.ts — integration only if required; affected prompt tests.
**Done when:** Generated prompts stay compact and agents can load required instructions.
**Verify:** Focused daemon prompt tests and isolated representative run.
**Commits:** bb8c328f — demand-loaded skill catalog. Independent review: focused daemon checks and typecheck passed; three baseline failures reproduced. Isolated provider proof before removal of the additional-directory grant is stale for read behavior; normal permission policy remains unchanged. Final isolated run with no grant and Ask preset: Codex read orchestrate and returned location-add, no approvals; Claude requested two approvals, both declined by the test, and reported it was blocked. No approval policy was changed.

## Stage 2 — Provider role context settings

**Tasks:** CLO-634
**Depends on:** Stage 1 (shared driver integration).
- [x] Complete
- [x] Persist role options and apply supported provider-specific launch settings.
- [x] Role UI exposes independent controls and explains unsupported providers.
- [x] Verify session creation, resume, fork, nested roles, required tools and unchanged policy through focused fixtures and live new/resume probes. Live fork and actual settings window remain unverified.

**Read:** research/providers.md, research/controlled-baseline.md.
**Files:** packages/protocol/src/commands.ts — role profiles; apps/daemon/src/db/appSettings.ts — snapshots; apps/daemon/src/runs/threads.ts, driver.ts, apps/daemon/src/workflows/workers.ts — effective role settings; apps/daemon/src/engine/acp/registry.ts, session.ts and provider modules — supported launch overrides; apps/desktop/src/renderer/features/settings/DelegationPage.tsx — role settings; affected tests.
**Done when:** Explicit role selections affect supported provider sessions while defaults remain compatible and unsupported controls are not misrepresented.
**Verify:** Focused protocol, daemon and desktop checks; isolated representative provider runs.
**Checks:** Independent review: daemon 318, protocol 61, desktop 21 passed. Coordinator fixed ambiguous Codex selection disclosure; desktop 21 passed again. Live probes confirmed Codex and Claude skill catalog reductions and supported MCP controls, including resume. Codex only selects supported names in user config.toml; other sources are outside selection. Claude MCP only supports all-or-nothing. No full suite or full live UI/fork check.
**Commits:** b810e338 — per-role provider context controls and explicit limits.
**Correction:** two common switches replace per-agent controls (`contextPolicy`); legacy per-agent choices kept until changed. Independent review passed; coordinator daemon rerun 321 passed (exit 0), protocol 62 and desktop 22 targeted tests passed, daemon and protocol typechecks passed. No new live provider run or actual settings window check; Codex partial MCP scope remains disclosed. Task CLO-636.
