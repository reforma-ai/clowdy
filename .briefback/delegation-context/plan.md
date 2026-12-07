# Delegation context

**Goal:** Reduce unnecessary startup context in Clowdy chats and make provider exposure independently configurable for delegation roles.
**Tasks:** CLO-632
**Approach:** Replace eager skill bodies with a compact bootstrap, then extend existing role settings and provider-specific launch overrides.

**Decisions**
- Normal chats and threads receive skill descriptions and exact file paths, not entire skill bodies; retain mandatory bootstrap and role rules.
- Provider skill catalog inclusion, MCP connections, and native tool exposure are separate role settings, with inherited provider defaults unless explicitly configured.
- Support only provider/session controls whose behavior can be validated. Preserve permissions, hooks, managed policy and required Clowdy tools. Unsupported controls must be clearly identified.
- Do not force Codex MCP deferral by default: the controlled experiment did not show a saving.

## Stage 1 — Demand-loaded Clowdy skills

**Tasks:** CLO-633
**Depends on:** None.
- [ ] Complete
- [ ] Normal and child chat bootstrap references the appropriate entry skills without embedding their bodies.
- [ ] Focused prompt regression checks and representative skill-loading behavior.

**Read:** research/clowdy-runtime.md, research/controlled-baseline.md.
**Files:** apps/daemon/src/runs/prompts.ts — skillPrompt and entry framing; apps/daemon/src/runs/driver.ts — integration only if required; affected prompt tests.
**Done when:** Generated prompts stay compact and agents can load required instructions.
**Verify:** Focused daemon prompt tests and isolated representative run.
**Commits:** None yet.

## Stage 2 — Provider role context settings

**Tasks:** CLO-634
**Depends on:** Stage 1 (shared driver integration).
- [ ] Complete
- [ ] Persist role options and apply supported provider-specific launch settings.
- [ ] Role UI exposes independent controls and explains unsupported providers.
- [ ] Verify session creation, resume, fork, nested roles, required tools and unchanged policy.

**Read:** research/providers.md, research/controlled-baseline.md.
**Files:** packages/protocol/src/commands.ts — role profiles; apps/daemon/src/db/appSettings.ts — snapshots; apps/daemon/src/runs/threads.ts, driver.ts, apps/daemon/src/workflows/workers.ts — effective role settings; apps/daemon/src/engine/acp/registry.ts, session.ts and provider modules — supported launch overrides; apps/desktop/src/renderer/features/settings/DelegationPage.tsx — role settings; affected tests.
**Done when:** Explicit role selections affect supported provider sessions while defaults remain compatible and unsupported controls are not misrepresented.
**Verify:** Focused protocol, daemon and desktop checks; isolated representative provider runs.
**Commits:** None yet.
