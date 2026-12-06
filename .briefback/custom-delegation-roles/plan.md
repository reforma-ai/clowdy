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
