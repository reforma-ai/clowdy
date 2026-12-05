# Desktop main responsibilities

> Keep stages unchecked until their verification and independent review are complete. The parent commits reviewed changes in the shared checkout.

**Goal:** Adapt the project's feature-slicing guidance and reorganize Electron main around coherent responsibilities without changing behavior.

**Decisions:** Keep browser alpha behavior and remote isolation; defer document-bound authorization to CLO-573 and duplicate failure rows to CLO-558. Manual visible testing follows this refactor. Keep matching project skill copies in both engine discovery roots; real directories work on Windows checkouts. Do not change Reforma or run the full suite without the user's approval.

## Stage 1 — Project skill

**Depends on:** None. Adapt Reforma's principles to Clowdy's actual boundaries and make the same skill discoverable to Codex and Claude. Verify frontmatter, links and both discovery roots; independent review the instructions.

- [x] Complete: project skill and references describe real ownership and discovery.

**Files:** `.agents/skills/feature-sliced-design/` (new); `.claude/skills/feature-sliced-design/` (matching Claude copy).

**Verify:** daemon scanner found both copies with no warnings; directory comparison passed. Skill-creator validator could not run because Python lacks PyYAML. Independent review passed after replacing a symlink with real copies for Windows portability. **Commit:** `59e4e5d0` — add feature-slicing guidance; Windows remains unverified.

## Stage 2 — Browser domains

**Depends on:** Stage 1. Group browser main-process responsibilities; split browser view and agent orchestrators along actual lifecycle, action and observation boundaries. Preserve public contracts and update consumers and fixtures together.

- [x] Complete: browser code is organized by responsibility with existing behavior preserved.

**Files:** `apps/desktop/src/main/browser/`, related browser tests and isolated check scripts; `apps/daemon/test/browser-control.test.ts` and `browser-electron.test.ts`.

**Progress:** Lease page-event observation, screenshot capture and navigation now have separate owners; the agent keeps lease lifecycle, action coordination and the coupled input/drag safety state. Same-URL handoff, pending navigation cleanup and a busy lease during capture have focused tests. Address policy, site permissions, controlled-page registry and input translation were extracted; the shared registry remains a singleton. Independent review found the old Electron fixture entry broken; a combined fixture entry fixes it and passed re-review. Browser modules now share `src/main/browser/`; element resolution and command parsing also have named owners. The refactor retains the existing guard callback and registry.

**Verify:** Focused desktop tests: 83 passed; desktop and daemon typechecks and changed desktop-file lint passed. The daemon socket integration rebuilt its hidden Electron fixture and passed open, read, click and screenshot. At 4059d0e1f plus uncommitted changes, after the additional executor extraction, the browser gate passed 186 tests and the isolated socket flow passed; the earlier integrated desktop gate passed 376 tests, the daemon browser gate passed 76, and the isolated socket flow passed open, AX read, coordinate and ref clicks and screenshot. Hidden synthetic browser-import verification passed with cache warnings. Both package typechecks, scoped Biome and main bundle build passed. The long fixture with the previously failed pointer assertion was not rerun. **Commit:** `2ebf3aa3` — organize browser and main lifecycles.

## Stage 3 — Main composition and integrated verification

**Depends on:** Stage 2. Extract cohesive lifecycle or integration responsibilities from `apps/desktop/src/main/index.ts`, keeping initialization and cleanup ordering explicit and existing isolation intact.

- [x] Complete: main composition is smaller and domain lifecycle remains observable.
- [x] Complete: independent review and integrated focused checks pass; record revision, dirty state and gaps on CLO-576.

**Files:** `apps/desktop/src/main/index.ts`, adjacent main domains and tests; `apps/desktop/AGENTS.md` if layout guidance changes.

**Progress:** `appUpdates.ts` owns the update lifecycle and `daemonLifecycle.ts` owns daemon startup and keeper wiring. Independent reviews passed both extractions and the browser stages; actual updater restart and live daemon replacement were not exercised.

**Verify:** The integrated focused desktop gate passed 376 tests, daemon browser gate passed 76, both package typechecks and scoped Biome passed, and a fresh main bundle built. The socket and import checks above used isolated hidden Electron profiles. No full suite or visible user interaction. **Commit:** `2ebf3aa3` — organize browser and main lifecycles; real update/restart and daemon replacement remain unverified.
