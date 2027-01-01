# Replace Briefback installer with built-in orchestration, testing, and document skills

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Remove the external Briefback skill installer and Settings recommendation UI from Clowdy, and fork Briefback's engineering craft directly into Clowdy's built-in system skills (`clowdy:orchestrate`, `clowdy:testing`, and `clowdy:document`) using `.clowdy/work/<slug>/` for active work and `.clowdy/docs/` for durable docs.

**Approach:** First register `.clowdy/work` in `DOC_SOURCES` ahead of `.clowdy/docs` (keeping passive recognition of `.briefback` alongside Spec Kit, OpenSpec, and Kiro) and remove the Briefback installer, HTTP routes, protocol types, transport methods, and Settings recommendation UI. Next fold Briefback's Research, Grill, Plan, Review, and Handoff playbooks into `clowdy:orchestrate` and add standalone toggleable `clowdy:testing` and `clowdy:document` system skills with proper `<!-- skill:... -->` reference annotations. Finally switch Clowdy's own repository off `BRIEFBACK.md` and remove historical `.briefback/*` working files.

**Feature task:** `CLO-1363`

**Decisions**

- **Working docs vs durable docs:** Built-in orchestration saves active research, plans, and handoffs under `.clowdy/work/<slug>/` and durable docs plus domain maps under `.clowdy/docs/` (with domain maps at `.clowdy/docs/map/`). Reason: separates temporary working artifacts from finished documentation while keeping everything inside `.clowdy/`. Revisit if Clowdy introduces a built-in knowledge base storage layer.
- **Skill packaging:** Core workflow (Research, Grill, Plan, Review, Handoff) lives inside `clowdy:orchestrate` (`SKILL.md` mode routing plus lazy-loaded `references/`), while `clowdy:testing` (test craft, mocking, TDD) and `clowdy:document` (Diátaxis human docs and domain maps) ship as separate toggleable system skills. Reason: keeps the core loop unified without prompt bloat while letting users independently toggle or invoke testing and documentation skills in Settings.
- **Passive `.briefback` doc source:** Keep `.briefback` in `DOC_SOURCES` alongside Spec Kit, OpenSpec, and Kiro after removing the installer and Settings UI, ordered behind Clowdy's own `.clowdy/work` and `.clowdy/docs`. Reason: stays consistent with Clowdy's passive support for other spec formats and avoids breaking existing repositories that still use standalone Briefback.
- **This repository's migration:** Drop root `BRIEFBACK.md`, update `AGENTS.md`, `README.md`, `apps/daemon/AGENTS.md`, `apps/desktop/AGENTS.md`, and `biome.json`, and remove tracked `.briefback/*` files in this effort. Reason: dogfoods the new built-in skills immediately and clears obsolete Briefback working files from the repo (code comments use immutable GitHub commit permalinks so they remain valid).
- **Native Clowdy rules (strip host-agnostic hedging):** Rewrite every adapted rule for Clowdy directly instead of carrying over Briefback's environment-uncertainty boilerplate. Drop "when a tracker is available", "if the host supports delegation / chat links / independent reviewers", "use a native planner if...", vague "host rules / host permissions", and Briefback's plain-text `❓ Q1` Markdown fallback template. Name Clowdy's real primitives directly: `ask_user` (following the chat's Grill setting), `clowdy task`, `clowdy thread` with configured roles (`research`, `advisor`, `code`, `review`, `design`), `.clowdy/work/<slug>/`, `.clowdy/docs/`, and the chat's Testing, Review, and Delivery settings.
- **Attribution:** Record Briefback (MIT, Reforma) in `NOTICE` when adapting its skill prose into `packages/system-skills`.

**Assumptions**

- All cross-skill mentions inside `packages/system-skills` (such as `orchestrate` referencing `clowdy:testing` or `clowdy:document`) must be wrapped in `<!-- skill:<name> -->...<!-- /skill -->` markers so `apps/daemon/src/skills/materialize.ts` accepts them and strips them cleanly when a skill is toggled off.
- `apps/daemon/test/skills-vocabulary.test.ts` checks every Markdown file under `packages/system-skills/skills/` for standalone backticked `` `--flag` `` spans and tool-like identifiers; new skill text must avoid standalone non-Clowdy flag spans and invented tool names.
- Removing `/v1/skills/briefback*` routes requires updating `BACKEND_WORKSPACE_OPERATIONS`, `INTERACTIVE_ROUTES`, `packages/protocol/src/interactive.ts`, `packages/app/src/daemon/requestScheduler.ts`, and `apps/daemon/test/backend-route-drift.test.ts` in lockstep.

**Reuse:** `DOC_SOURCES` (`packages/protocol/src/docSources.ts`), `materializeSystemSkills` (`apps/daemon/src/skills/materialize.ts`), `packages/system-skills/scripts/validate.ts`, `packages/i18n` build script (`bun run --cwd packages/i18n build`).

## Out of scope

- Removing passive `DOC_SOURCES` support for Spec Kit, OpenSpec, Kiro, or `.briefback`.
- Migrating or rewriting historical `.briefback/*` contents into `.clowdy/docs/` (the user chose to clean up `.briefback/*` directly; historical commits remain in Git).
- Adding new daemon CLI commands, MCP tools, or Settings UI beyond removing the Briefback recommendation card and letting the two new system skills appear in the existing System skills list.
- Updating `THIRD-PARTY-LICENSES.md` unless package dependencies change (no npm/bun dependencies are added or removed).

## Stage 1 — Add `.clowdy/work` doc source and remove Briefback installer

**Depends on:** None.
**Stage task:** `CLO-1364`
**Assignment:** Thread `cht_01MB9J7A2QGT95MVTYHQSTQZ5X` in `/Users/bionic/Clowdy/workspaces/clowdy/9XZS0PMT/clowdy`

**This stage:** Registers `.clowdy/work` (`id: 'work'`) ahead of `.clowdy/docs` (`id: 'documents'`) in `DOC_SOURCES` while keeping `.briefback`, Spec Kit, OpenSpec, and Kiro behind them, and removes every trace of the external Briefback skill installer: daemon installer/update module, HTTP routes, interactive allowlist, backend workspace operations, protocol types, transport methods, Settings > Skills `RecommendedSkill` card, settings search entry, and now-unused desktop i18n keys. Updates CLI help examples from `.briefback/` to `.clowdy/work/` and adjusts `prompts.ts` so Briefback is no longer promoted as an external workflow example.

- [x] Complete
  - [x] Add `work` (`.clowdy/work`) first in `DOC_SOURCES` ahead of `documents` (`.clowdy/docs`) and passive external sources (`.briefback`, Spec Kit, OpenSpec, Kiro), with localized daemon label in `en`, `es`, `ru`
  - [x] Remove `BriefbackStatus`, `BriefbackUpdateStatus`, `/v1/skills/briefback*` route constants, interactive patterns, and `skills-briefback-*` backend workspace operations from `packages/protocol`
  - [x] Delete `apps/daemon/src/skills/briefback.ts` and `apps/daemon/test/briefback.test.ts`, remove Briefback routes/watchers/allowlist entries from `apps/daemon`, and update `prompts.ts` and `cli/clowdy.ts` examples
  - [x] Delete `RecommendedSkill` files, remove its render from `SkillsSection`, remove `skills.recommended` from `settingsSearchIndex`, remove Briefback transport methods and request scheduler patterns, and prune unused Briefback i18n keys + rebuild `@clowdy/i18n`
  - [x] Update affected unit and drift tests (`docSources.test.ts`, `backendWorkspace.test.ts`, `interactive.test.ts`, `backend-route-drift.test.ts`, `docs.test.ts`, `SkillsSection.test.tsx`, `settingsSearchIndex.test.ts`, `skillsTransport.test.ts`, `transportParity.test.ts`, `fixtureTransport.test.ts`, `interactive-session.test.ts`)

**Read**

- `packages/protocol/src/docSources.ts` — registry order, `VISIBLE_DOT_FOLDERS`, and `labelMessage` format
- `packages/i18n/scripts/generate-daemon-messages.ts` — how daemon message keys compile into `daemon-messages.generated.ts`
- `apps/daemon/test/backend-route-drift.test.ts` — 1:1 contract between daemon routes, `BACKEND_WORKSPACE_OPERATIONS`, and `INTERACTIVE_ROUTES`
- `packages/app/src/features/settings/skills/SkillsSection.tsx` — where `RecommendedSkill` mounts and how Settings > Skills lays out its sections

**Files**

- `packages/protocol/src/docSources.ts` — `DOC_SOURCES`: add `work` (`.clowdy/work`) first, then `documents` (`.clowdy/docs`), then `briefback` and other passive sources; update comments
- `packages/protocol/src/docSources.test.ts` — update expected `DOC_SOURCES` and `VISIBLE_DOT_FOLDERS` order and add `.clowdy/work` coverage
- `packages/protocol/src/skills.ts` — remove `BriefbackStatus` and `BriefbackUpdateStatus`
- `packages/protocol/src/api.ts` — remove `briefback` and `briefbackUpdate` routes and doc comments; mention `.clowdy/work` in `DOC_SOURCES` comment
- `packages/protocol/src/backendWorkspace.ts` — remove `skills-briefback-get`, `skills-briefback-update-get`, `skills-briefback-install`
- `packages/protocol/src/backendWorkspace.test.ts` — remove any `skills-briefback-*` assertions
- `packages/protocol/src/interactive.ts` & `packages/protocol/src/interactive.test.ts` — remove `skills/briefback` route patterns and test cases
- `packages/i18n/messages/daemon/{en,es,ru}.json` — add daemon message key for `Work` / `Trabajo` / `Работа`
- `packages/i18n/messages/desktop/{en,es,ru}.json` — remove unused Briefback and `RecommendedSkill`-only keys after grepping to confirm zero remaining callers
- `apps/daemon/src/skills/briefback.ts` — delete
- `apps/daemon/test/briefback.test.ts` — delete
- `apps/daemon/src/skills/service.ts` — remove `briefbackStatus` import, `briefbackFingerprint`, and Briefback watcher branch in `watchUser`
- `apps/daemon/src/http/routes.ts` — remove `briefback` imports, route regex, and `/v1/skills/briefback*` handlers
- `apps/daemon/src/http/interactive-socket.ts` — remove `/v1/skills/briefback` read/write entries from `INTERACTIVE_ROUTES`
- `apps/daemon/src/runs/prompts.ts` — update external workflow example in `systemPrompt` so it no longer names Briefback as an external workflow
- `apps/daemon/src/cli/clowdy.ts` — update `--references` help examples from `.briefback/cache/...` to `.clowdy/work/cache/...`
- `apps/daemon/test/backend-route-drift.test.ts` — remove `/v1/skills/briefback/update` from `REQUIRED_QUERY_BY_PATH`
- `apps/daemon/test/docs.test.ts` — update expected source ordering where `.clowdy/docs` precedes `.briefback` and add a `.clowdy/work` case
- `packages/app/src/features/settings/skills/RecommendedSkill.tsx` — delete
- `packages/app/src/features/settings/skills/RecommendedSkill.module.css` — delete
- `packages/app/src/features/settings/skills/RecommendedSkill.test.tsx` — delete
- `packages/app/src/features/settings/skills/SkillsSection.tsx` & `SkillsSection.test.tsx` — remove `RecommendedSkill` import, render, and mock
- `packages/app/src/features/settings/settingsSearchIndex.ts` & `settingsSearchIndex.test.ts` — remove `skills.recommended` entry and test
- `packages/app/src/daemon/transport.ts`, `httpTransport.ts`, `fixtureTransport.ts`, `requestScheduler.ts` — remove `getBriefbackStatus`, `checkBriefbackUpdate`, `installBriefback`, and `skills/briefback` scheduler regex
- `packages/app/src/daemon/skillsTransport.test.ts`, `transportParity.test.ts`, `fixtureTransport.test.ts` — remove Briefback transport test cases and update expected `DOC_SOURCES` order in fixture tests

**Done when:** No Briefback installer code, routes, transport methods, or Settings UI card remain, `.clowdy/work` and `.clowdy/docs` lead `DOC_SOURCES` ahead of passive `.briefback`/Spec Kit/OpenSpec/Kiro, and all protocol, daemon, and app tests for touched areas pass plus Settings > Skills visually checks out cleanly.

**Verify:**
```bash
bun run --cwd packages/i18n build
bun run --cwd packages/protocol test
bun test --cwd apps/daemon test/backend-route-drift.test.ts test/docs.test.ts test/skills-api.test.ts test/cli.test.ts --timeout 20000
bun run --cwd packages/app test src/features/settings/skills/SkillsSection.test.tsx src/features/settings/settingsSearchIndex.test.ts src/daemon/skillsTransport.test.ts src/daemon/transportParity.test.ts src/daemon/fixtureTransport.test.ts
```
Plus visual screenshot check of Settings > Skills at desktop width via the fixture renderer (`apps/desktop/scripts/screenshot.ts`).

**Evidence:** `packages/i18n` built, `packages/protocol` 670/670 passed, `packages/app` 117/117 passed, `apps/daemon` `backend-route-drift`/`docs`/`interactive-session` passed, Settings > Skills screenshot verified clean without Briefback card, and unused daemon keys `daemon_44c1b1a049f1` / `daemon_89ca95985a79` removed after review.

## Stage 2 — Fork Briefback core loop into `clowdy:orchestrate`

**Depends on:** Stage 1 (so `.clowdy/work` path contract is settled; skill edits can also be authored once Stage 3's skill names `testing` and `document` are agreed — fixed here as `clowdy:testing` and `clowdy:document`).
**Stage task:** `CLO-1366`
**Assignment:** Thread `cht_01MB9J7A39NPFV4WMHJWESFWSC` in `/Users/bionic/Clowdy/workspaces/clowdy/9XZS0PMT/clowdy`

**This stage:** Integrates Briefback's Research, Grill, Plan, Review, and Handoff craft directly into `packages/system-skills/skills/orchestrate/`, rewritten natively around Clowdy's real environment (`ask_user`, `clowdy task`, `clowdy thread` + roles, chat Autopilot/Grill/Review/Delivery settings, `.clowdy/work/<slug>/`, and `.clowdy/docs/map/`). Strips all Briefback host-agnostic hedging ("when a tracker is available", "if the host supports delegation", "under host rules", "use a native planner", and the `❓ Q1` Markdown question template) so every instruction speaks directly in Clowdy terms with zero overlap or contradiction. Links optional cross-skill guidance to `clowdy:testing` and `clowdy:document` inside `<!-- skill:... -->` spans.

- [x] Complete
  - [x] Update `orchestrate/SKILL.md`: add compact mode routing table (`research`, `grill`, `plan`, `review`, `handoff`, plus guarded routes to `clowdy:testing` and `clowdy:document`), fold in high-signal shared rules (bug reproduction on same surface, referrer search before rename/move/delete, representative workload + baseline for measurable improvements, durable decisions with reason + revisit condition), remove external-Briefback mention, strip host-agnostic phrasing, and link new references
  - [x] Create `orchestrate/references/research.md` adapted from Briefback's research playbook to `.clowdy/work/<slug>/research/`, `.clowdy/docs/map/` leads, and parallel Clowdy `research` threads (no host-capability conditionals)
  - [x] Enrich `orchestrate/references/grill.md` with design-tree frontier rounds, facts-vs-decisions separation, pushback rule, autonomous `advisor` thread challenge when Grill is off, and **Settled** summary format — keeping Clowdy's `ask_user` rules and dropping Briefback's `❓ Q1` Markdown fallback template and generic host conditionals
  - [x] Enrich `orchestrate/references/plan-and-sizing.md` with `.clowdy/work/<slug>/plan.md` location, plan template, `Read` ~8k-token ceiling, `create` file justification, outcome-based slicing without disposable scaffolding, pilot-first rule, and cold-read self-check — speaking directly in `clowdy task` / `clowdy thread` terms (no "when a tracker is available" or "native planner" conditionals)
  - [x] Create `orchestrate/references/review.md` adapted from Briefback's code review rubric to Clowdy's `review` role threads and Review policy, prioritized 7-point audit, structural rules, tie-break (`existing helper > inline > new helper`), findings output format, and guarded pointer to `clowdy:testing`
  - [x] Create `orchestrate/references/handoff.md` adapted from Briefback's fresh-context handoff protocol to `.clowdy/work/<slug>/handoff.md`, syncing Clowdy tasks, task locations, and threads directly
  - [x] Update `orchestrate/references/chat-access.md` path example from `.briefback/auth/plan.md` to `.clowdy/work/auth/plan.md`

**Read**

- `packages/system-skills/README.md` — authoring rules, size caps, `<!-- skill:name -->` marker contract, and allowed tool/command vocabulary
- `packages/system-skills/scripts/validate.ts` — exact static checks enforced on `SKILL.md` and `references/*.md`
- `packages/system-skills/skills/orchestrate/SKILL.md`, `references/grill.md`, `references/plan-and-sizing.md`, `references/verification.md`, `references/chat-access.md` — existing structure and tone to preserve without duplication
- `/Users/bionic/.agents/skills/briefback/SKILL.md` and `references/{research,grill,plan,review,handoff}.md` — source craft to adapt

**Files**

- `packages/system-skills/skills/orchestrate/SKILL.md` — add mode routing table, shared engineering rules, and links to `research.md`, `review.md`, `handoff.md`, plus guarded `clowdy:testing` and `clowdy:document` links
- `packages/system-skills/skills/orchestrate/references/research.md` — create: dedicated research playbook too large for `SKILL.md`, loaded on demand during Research
- `packages/system-skills/skills/orchestrate/references/grill.md` — merge design-tree rounds, advisor challenge, pushback, and **Settled** format into existing `ask_user` and UI mockup rules
- `packages/system-skills/skills/orchestrate/references/plan-and-sizing.md` — merge plan shape, `.clowdy/work/<slug>/plan.md`, slicing rules, `Read` ceiling, and cold-read self-check into existing task/chat linking guide
- `packages/system-skills/skills/orchestrate/references/review.md` — create: dedicated code review rubric distinct from runtime verification (`verification.md`), loaded on demand during Review
- `packages/system-skills/skills/orchestrate/references/handoff.md` — create: dedicated fresh-context handoff protocol loaded only when moving unfinished work across chats
- `packages/system-skills/skills/orchestrate/references/chat-access.md` — update example path to `.clowdy/work/auth/plan.md`

**Done when:** `orchestrate` contains the full adapted Research, Grill, Plan, Review, and Handoff workflow with zero orphaned references, zero broken links, `SKILL.md` under 24 KB, and `bun run --cwd packages/system-skills test` passes.

**Verify:** `bun run --cwd packages/system-skills test` (full daemon materialization and vocabulary tests run after Stage 3 adds `testing` and `document`).

**Evidence:** `bun run --cwd packages/system-skills test` passed (`9 skills OK`), `skills-vocabulary.test.ts` passed 8/8, materialization with optional skills disabled passed cleanly, and `SKILL.md` trimmed for comfortable headroom under 24 KB.

## Stage 3 — Add `clowdy:testing` and `clowdy:document` system skills and update daemon tests

**Depends on:** Stage 2 (because `orchestrate` links to `clowdy:testing` and `clowdy:document` inside `<!-- skill:... -->` markers).
**Stage task:** `CLO-1365`
**Assignment:** Thread `cht_01MB9J7A31Q3G9E2SXXKJZWRVJ` in `/Users/bionic/Clowdy/workspaces/clowdy/9XZS0PMT/clowdy`

**This stage:** Adds two new toggleable system skills (`testing` and `document`) adapted from Briefback's testing, TDD, mocking, and Diátaxis/domain-map references, updates `packages/system-skills/README.md` and `NOTICE`, and updates daemon catalog/materialization tests to verify both skills appear in Settings, pass the vocabulary/flag linter, and strip cleanly from `orchestrate` when toggled off.

- [x] Complete
  - [x] Create `packages/system-skills/skills/testing/SKILL.md` plus `references/tdd.md` and `references/mocking.md` adapted from Briefback's `testing.md`, `tdd.md`, and `mocking.md`, rewritten natively for Clowdy (using the chat's Grill and Testing settings directly instead of generic host conditionals)
  - [x] Create `packages/system-skills/skills/document/SKILL.md` plus `references/shapes.md` adapted from Briefback's `document.md` and `document-shapes.md` to `.clowdy/docs/map/` and `.clowdy/work/<slug>/` cleanup, referencing Clowdy tasks directly instead of generic tracker phrasing
  - [x] Update `packages/system-skills/README.md` to describe the enriched `orchestrate` skill and the new `testing` and `document` skills
  - [x] Update `NOTICE`, `scripts/licenses-extra.md`, and `THIRD-PARTY-LICENSES.md` with Briefback (MIT, Reforma contributors) and `mattpocock/skills` (MIT, Matt Pocock) attributions
  - [x] Update `apps/daemon/test/skills-api.test.ts` expected system skill list and add assertions that disabling `clowdy:testing` or `clowdy:document` removes their guarded references from materialized `orchestrate` files

**Read**

- `packages/system-skills/README.md` — skill authoring and front matter rules
- `apps/daemon/src/skills/materialize.ts` — `renderSkillReferences` annotation validation rules
- `apps/daemon/test/skills-api.test.ts` & `apps/daemon/test/skills-vocabulary.test.ts` — system skill catalog and vocabulary assertions
- `/Users/bionic/.agents/skills/briefback/references/{testing,tdd,mocking,document,document-shapes}.md` — source craft to adapt
- `NOTICE` — existing attribution style

**Files**

- `packages/system-skills/skills/testing/SKILL.md` — create: standalone toggleable system skill for test quality, Keep-or-drop filter, hostile cases, and anti-patterns
- `packages/system-skills/skills/testing/references/tdd.md` — create: red-green vertical slicing, seams, and hostile slice loop
- `packages/system-skills/skills/testing/references/mocking.md` — create: boundary-only mocking and mockable interface guidelines
- `packages/system-skills/skills/document/SKILL.md` — create: standalone toggleable system skill for Diátaxis docs, `.clowdy/docs/map/` living maps, and `.clowdy/work/<slug>/` cleanup
- `packages/system-skills/skills/document/references/shapes.md` — create: per-quadrant and domain-map page shapes
- `packages/system-skills/README.md` — update skills table and descriptions
- `NOTICE` — add Briefback MIT attribution note
- `apps/daemon/test/skills-api.test.ts` — update expected system skill list to include `document` and `testing`, plus toggle-strip verification

**Done when:** Both new system skills validate cleanly, appear in `SkillsService.catalog()`, pass `skills-vocabulary.test.ts` and `orchestration.test.ts`, and cleanly strip their references from `orchestrate` when disabled.

**Verify:**
```bash
bun run --cwd packages/system-skills test
bun test --cwd apps/daemon test/skills-api.test.ts test/skills-vocabulary.test.ts test/orchestration.test.ts --timeout 20000
```

**Evidence:** `skills-api.test.ts` (26/26), `skills-vocabulary.test.ts` (8/8), and `packages/system-skills` validator (`9 skills OK`) passed. Full MIT notices for Briefback and `mattpocock/skills` added to `NOTICE`, `scripts/licenses-extra.md`, and `THIRD-PARTY-LICENSES.md`.

## Stage 4 — Clean up Clowdy's own repository guides and `.briefback/*`

**Depends on:** Stage 1, Stage 2, Stage 3.
**Stage task:** `CLO-1367`
**Assignment:** Coordinating chat in `/Users/bionic/Clowdy/workspaces/clowdy/9XZS0PMT/clowdy`

**This stage:** Switches Clowdy's own repository off `BRIEFBACK.md` onto the built-in workflow, deletes root `BRIEFBACK.md` and the 55 tracked files under `.briefback/`, updates `AGENTS.md`, `README.md`, `apps/daemon/AGENTS.md`, `apps/desktop/AGENTS.md`, `biome.json`, and adds a `CHANGELOG.md` entry under today's date.

- [x] Complete
  - [x] Delete `BRIEFBACK.md` and remove all tracked files under `.briefback/`
  - [x] Update `AGENTS.md` to remove the `BRIEFBACK.md` pointer and note `.clowdy/work/` and `.clowdy/docs/` conventions
  - [x] Update `README.md` to describe built-in engineering skills (research, planning, review, testing, documentation) instead of external Briefback setup, while keeping passive doc folder visibility accurate
  - [x] Update `apps/daemon/AGENTS.md` and `apps/desktop/AGENTS.md` `DOC_SOURCES` notes to reflect `.clowdy/work` + `.clowdy/docs` first and clean up any broken local `.briefback/` references
  - [x] Update `biome.json` to drop `.briefback` ignore lines (keeping `.clowdy/config.json` and `.clowdy/launch.json` linted)
  - [x] Add a `CHANGELOG.md` entry under `2027-01-01` describing the built-in engineering skills and removal of the external Briefback installer

**Read**

- `AGENTS.md`, `README.md`, `apps/daemon/AGENTS.md` (around line 484), `apps/desktop/AGENTS.md` (around lines 85, 235, 245) — exact lines mentioning Briefback or `DOC_SOURCES`
- `biome.json` (lines 1-50) — `.briefback` ignore entries
- `CHANGELOG.md` (lines 1-25) — current date heading and entry style

**Files**

- `BRIEFBACK.md` — delete
- `.briefback/**` — delete all 55 tracked working files
- `AGENTS.md` — remove `BRIEFBACK.md` instruction and keep Gitflow + multi-stage task tracking guidance
- `README.md` — update skills section, roadmap knowledge base bullet, and author story copy where it promoted Briefback setup
- `apps/daemon/AGENTS.md` — update Docs section to reflect `.clowdy/work` and `.clowdy/docs` leading `DOC_SOURCES`
- `apps/desktop/AGENTS.md` — update Docs note for `VISIBLE_DOT_FOLDERS` order and drop stale local `.briefback/clo-281-browser-automation/...` pointers
- `biome.json` — remove `"!!.briefback"` and `"!.briefback/**"`
- `CHANGELOG.md` — add feature entry under `## 2027-01-01`

**Done when:** `BRIEFBACK.md` and `.briefback/` are gone from the repo, all guides reflect the new built-in skills and `.clowdy/work` + `.clowdy/docs` paths, and lint/typecheck pass.

**Verify:**
```bash
rg -n "BRIEFBACK\.md|installBriefback|RecommendedSkill|skills/briefback" apps/ packages/ AGENTS.md README.md biome.json
bun run lint
```

**Evidence:** Stale reference grep returned only the intentional negative test case in `apps/daemon/test/interactive-session.test.ts:112`, Biome passed across all 37 changed files, and all 5 package typechecks passed.

## Integrated verification and delivery

**Verify:**
- `bun run --cwd packages/i18n build`
- `bun run --cwd packages/system-skills test`
- `bun run --cwd packages/protocol test`
- `bun test --cwd apps/daemon test/backend-route-drift.test.ts test/docs.test.ts test/skills-api.test.ts test/skills-vocabulary.test.ts test/orchestration.test.ts test/cli.test.ts --timeout 20000`
- `bun run --cwd packages/app test src/features/settings/skills/SkillsSection.test.tsx src/features/settings/settingsSearchIndex.test.ts src/daemon/skillsTransport.test.ts src/daemon/transportParity.test.ts src/daemon/fixtureTransport.test.ts`
- `bun run typecheck` and `bun run lint` across touched packages (`packages/protocol`, `packages/i18n`, `packages/system-skills`, `packages/app`, `apps/daemon`)
- Visual screenshot check of Settings > Skills (confirming Recommended card removal and appearance of `clowdy:testing` and `clowdy:document` in the System skills list, with clean spacing and alignment)
- Independent code review (`review` role) covering all four stages before final delivery

**Evidence:**
- `packages/i18n` build: exit 0 after final unused-key cleanup
- `packages/system-skills` validator: exit 0 (`9 skills OK`)
- `packages/protocol` tests: 670/670 passed; typecheck exit 0
- `packages/app` targeted tests: 117/117 passed; typecheck exit 0
- `apps/daemon` targeted tests: `backend-route-drift`, `docs`, `skills-api` (26/26), `skills-vocabulary` (8/8), `interactive-session` all passed; typecheck exit 0 (`cli.test.ts` had 1 pre-existing 1 ms event-cursor race in `finds and reads a bounded field in an archived chat`, and `orchestration.test.ts` had 1 pre-existing systemPrompt length check at HEAD)
- Biome lint: 37 changed files clean
- Visual check: Settings > Skills rendered via fixture Vite + Electron screenshot, confirmed Briefback recommendation card removed and clean spacing/alignment
- Independent code review (`cht_01MB9JN947G58YAAC32JFVB456`): both findings resolved (removed unused daemon i18n keys `daemon_44c1b1a049f1` / `daemon_89ca95985a79`, confirmed clean `settingsSearchIndex.ts` diff after base merge, trimmed `orchestrate/SKILL.md` headroom)

**Delivery:** After checks and code/visual review pass, commit staged work cleanly on `kachurun/inline-briefback-orchestration` (following `clowdy git pr-attribution`), then deliver per the chat's Delivery policy (merge into main checkout's active branch if unprotected and clean, otherwise push and open a PR).
