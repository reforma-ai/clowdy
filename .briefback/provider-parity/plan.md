# Provider parity and scalable integration

> Keep this plan current. Mark a stage complete only after verification, review, and commit. Record commits and checks below.

**Goal:** Make supported agent capabilities available consistently and keep provider-specific policy in provider modules as the provider catalog grows.

**Approach:** Use the daemon's registered providers as the catalog, keep generic protocol mechanics shared, and express vendor-specific behavior in each provider. Confirm capabilities through evidence rather than assuming every agent supports the same operations.

**Decisions**
- Preserve existing saved settings, default order, permission semantics, and custom-agent compatibility.
- Show registered providers without claiming that unavailable account, model, or other capabilities exist.
- Verify Cursor's actual child-session protocol before implementing its support; investigate the original stall separately.
- Leave external provider limitations explicit and record unverified behavior. Avoid test suite execution in implementation threads; the coordinator runs integrated checks.
- Keep shared protocol and UI mechanisms generic; use provider-owned declarations for vendor-specific policy. Revisit boundaries if a real protocol integration needs a different contract.

**Reuse:** `apps/daemon/src/providers/types.ts` and `builtin.ts`; ACP session layers and child-run mapping; desktop `providerAgents`; existing Git generation runners.

## Out of scope
- Adding new provider products already tracked in CLO-431; coordinate rather than duplicate that work.
- Replacing the running app or restarting it during implementation.

## Stage 1 — Registered providers in desktop (CLO-461)

**Depends on:** None.

Remove the desktop allowlist and make registered agents visible safely in settings and selection, including custom agents and missing model catalogs.

- [x] Complete
  - [x] Settings and selection follow registered agents while preserving order and status
  - [x] Unknown marks and unavailable capabilities degrade gracefully

**Files:** `apps/desktop/src/renderer/features/settings/providers/providerView.ts`, its callers and focused tests; desktop guide if behavior changes.

**Done when:** A registered fourth agent is usable in relevant surfaces without pretending unsupported capabilities exist.
**Verify:** Focused desktop provider, model picker and selection tests and a representative desktop flow.
**Commits:** 1ac76a04f — registered provider surfaces; checked: 351 desktop tests and typecheck, isolated Electron with injected Gemini selecting provider default; not checked: signed-in Gemini, Windows and packaged UI.

## Stage 2 — Provider-owned Git text generation (CLO-462)

**Depends on:** None.

Move recipes and supported selection into provider declarations, retaining behavior and old preferences for Claude, Codex and Cursor.

- [x] Complete
  - [x] Shared runners and protocol do not require edits for every new Git text provider
  - [x] Existing fallback, security and cancellation behavior remains intact

**Files:** `apps/daemon/src/providers/generate.ts`, `prDescription.ts`, provider modules, registry and Git callers; `packages/protocol/src/agents.ts`; desktop Source Control settings and focused tests.

**Done when:** A provider can declare Git text support without shared vendor-specific branches and existing choices remain compatible.
**Verify:** Focused daemon Git generation tests, protocol tests, desktop settings tests and type checks.
**Commits:** eff9a9a84 — provider-owned Git text generation; checked: 158 daemon tests (combined), 104 protocol and 351 desktop tests, real Codex and Claude and Cursor retry on temporary repo; not checked: Windows/Linux, broader accounts; one initial Cursor PR generation failure had no established cause (CLO-465).

## Stage 3 — Cursor child sessions (CLO-349)

**Depends on:** None; design follows actual protocol research.

Implement supported Cursor subagent activity and investigate the observed stalled Task separately.

- [x] Complete
  - [x] Child activity and termination are associated with the correct parent call
  - [x] The reported stall is investigated and any in-scope cause addressed

**Files:** `apps/daemon/src/providers/cursor/index.ts`, `apps/daemon/src/engine/acp/v1.ts`, `mapper.ts`, `v2.ts`, `children.ts`, relevant daemon tests, as warranted by the protocol probe.

**Done when:** A real isolated Cursor session shows its child activity and final state correctly, with limits documented.
**Verify:** Focused ACP and run tests plus isolated real Cursor flow, including cancellation and concurrency where supported.
**Commits:** 1dab22cf and 13f4257dd — Cursor child sessions and linked cards; checked: 158 daemon tests and 83 desktop tests passed, real Cursor child completion and parent cancellation through isolated daemon, Electron card and child navigation; not checked: real concurrent/error/replay cases, built-in discovery, packaged app and Windows.

## Stage 4 — Provider-owned launch and runtime policies

**Depends on:** Stages 2 and 3, to avoid conflicting ownership of shared registry and ACP code.

Move vendor-specific launch effects, limits, names and question matching into provider declarations while preserving configuration precedence and permission rules. Keep protocol-shaped logic shared where it is genuinely generic.

- [x] Complete
  - [x] Common registry no longer contains provider-specific launch policy
  - [x] Limits and question matching derive from declarations without altering existing behavior

**Files:** `apps/daemon/src/engine/acp/catalog.ts`, `registry.ts`, `apps/daemon/src/providers/claude/index.ts`, `codex/index.ts`, `cursor/index.ts`, `apps/daemon/src/config.ts`, `runs/limits.ts`, `runs/run-tools.ts`, focused tests.

**Done when:** An additional provider can declare these policies without vendor-specific conditionals in the shared runtime.
**Verify:** Focused registry, ACP session, limits and question tests; compare existing environment precedence.
**Commits:** e611b24c3 and eca4437d2 — provider runtime policies and config boundary; checked: 317 daemon tests, root typecheck and lint, desktop data-dir test, isolated daemon startup and cap validation; not checked: non-macOS and real Gemini permissions.

## Stage 5 — Verified capability parity

**Depends on:** Stages 1 and 4.

Probe installed providers and their current primary documentation; enable only supported, verified capabilities using provider-owned fields and document remaining gaps.

- [x] Complete
  - [x] Evidence-backed feasible parity improvements implemented
  - [x] Remaining unknowns and unsupported capabilities recorded

**Files:** `apps/daemon/src/providers/` modules and relevant tests; `.briefback/provider-parity/research/` for evidence.

**Done when:** Each investigated provider's added capability is backed by a probe or primary documentation and gaps are explicit.
**Verify:** Focused provider tests and isolated real provider flows where available.
**Commits:** d79271534, 4ca42ae60, ff032ae85, 2f83c1630, ba41e3105 — OpenCode, Gemini, omp, and Hermes capabilities. Checked: disposable provider handshakes and Hermes compaction with a local mock, focused daemon tests, and the full integrated test suite at ba41e3105. Not checked: real accounts and model responses, actual omp compaction, Hermes post-compression reload, and other platforms. Copilot and Grok required sign-in to open a session; OpenCode did not advertise compact in the tested release.

## Stage 6 — Provider-owned discovery and usage facts (CLO-466)

**Depends on:** Stage 4; independent of Stage 5 when file ownership is disjoint.

Move provider-specific installation locations and usage-window classification out of shared discovery and desktop display. Keep common mechanisms generic, preserve older daemon/client compatibility and existing provider output.

- [x] Complete
  - [x] Provider-owned discovery hints include any vendor-specific installation directories
  - [x] Usage presentation receives classification from provider-produced metadata rather than vendor-specific IDs, with a compatible fallback

**Files:** `apps/daemon/src/engine/acp/discovery.ts`, `registry.ts`, `catalog.ts`, `apps/daemon/src/providers/claude/index.ts`, provider account readers, `packages/protocol/src/agents.ts`, `apps/desktop/src/renderer/features/settings/providers/providerView.ts` and focused tests.

**Done when:** Existing providers retain discovery and usage behavior and a new provider can define its own facts without editing shared vendor conditionals.
**Verify:** Focused daemon discovery/provider tests, protocol compatibility tests, desktop provider and usage tests, and an isolated UI check.
**Commits:** b4699bb67 — provider discovery and usage classification; checked: daemon 145, desktop 108, protocol 104, root typecheck and isolated Electron fixtures; not checked: signed-in accounts, actual old daemon, Windows and packaged UI.
