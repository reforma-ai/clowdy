# Planning tracked work

Create a task when someone must track, coordinate or resume the work. Chat started from a task: use that task. A quick fix or a question needs no task just for the record.

Save a plan when work has several stages, non-obvious dependencies or a likely handoff. Compact work keeps settled decisions in chat. Start from current [research](research.md) and the **Settled** decisions of [grill](grill.md), resolving facts or decisions that could change a stage before slicing.

A plan-only request always produces a plan and stops there. Put any tasks it creates in Backlog (`--status backlog`) so Autopilot does not start them prematurely.

## Write the plan

Update the existing plan when one exists; otherwise write `.clowdy/work/<slug>/plan.md` beside the feature's research.

```markdown
# <Feature>

> Keep this plan current: check off outcomes, record scope changes, findings and evidence.
> A stage is complete when its outcome, review and required checks pass.

**Goal:** <one sentence>
**Approach:** <2-3 sentences on how the pieces fit>
**Feature task:** `<key>`
**Research and specs:** <links>

**Decisions**
- <choice>. Reason: <why>. Revisit if <condition>.

**Assumptions**
- <material assumption>

**Reuse:** <existing APIs to call, with paths>

## Out of scope
- <agreed exclusion>

## Stage 1: <title>

**Depends on:** None.
**Stage task:** `<key>`
**Assignment:** <working chat and checkout, once assigned>

**This stage:** <2-4 sentences for someone who was not in this chat: why it exists, the outcome it reaches, the decisions that bind it>

- [ ] Complete
  - [ ] <outcome>

**Read**
- `path`: <why this stage needs it>

**Files**
- `path`: `symbol`, <what changes>
- `path`: create, cannot live in `<existing file>` because <reason>

**Done when:** <one observable sentence>
**Verify:** <command or acceptance flow>
**Evidence:** <review result, checks, limits, commits>

## Integrated verification and delivery

**Verify:** <gates and acceptance flows for the combined result>
**Evidence:** <observations and limits>
**Delivery:** <target under the chat's Delivery policy, then the result>
```

- Commit to one approach: no menu, TBD, "handle edge cases" or "similar to Stage 1".
- **Depends on** lists real prerequisites without cycles, numbered before dependents.
- **Read** names what a worker needs besides the plan and edited files (contracts, neighboring code, map and research pages), each with its reason, or `None`. Keep **Decisions**, stage text and **Read** within roughly 8,000 tokens; narrow **Read** first, then consider splitting the stage.
- **Files** lists edits. Every `create` line names the existing file it cannot join and why; put one-call helpers, pass-throughs and barrels at the call site. Every cited path exists or is marked `create`.

## Slice into stages

- Slice by outcome, dependency and reviewability, not by file count. Each stage reaches one coherent, checkable outcome and leaves the repo consistent (it need not ship alone).
- Never add temporary production mocks, adapters or scaffolding for an intermediate stage; combine stages instead.
- Separate distinct areas (such as backend and frontend) when each has a clear review boundary; combine them when one side is minor or clearer to review together.
- Give a foundation its own stage only when another consumer can use it, it reduces real risk, or it needs separate verification.
- Split a stage with distinct outcomes, independent architectural choices, very different verification, or too much context for one reliable pass.
- For risky repetitive work, finish, review and verify one pilot first, then parallelize independent targets.

## Check the plan

Map every settled decision to a stage or **Out of scope**, and every material assumption to **Assumptions**. Cold-read one stage as a fresh agent: from **Decisions**, the stage text, **Read**, **Files** and **Verify** alone, can it start and tell when it is done? Fix gaps with the missing fact, not extra prose. Give the user the plan path and add it to the chat's Outputs.

## Link the plan, tasks and chats

Set up these links before implementing any multi-stage plan (including plans from a project workflow or quick work that grew):

1. Reuse or create one feature task and one child task per stage (`--parent`), using `--depends-on` only for real prerequisites. Dependencies record ordering and context, not a hard gate: check whether a prerequisite is actually available even if it is in Review or canceled. The parent task is the whole, closed only after verifying the integrated result.
2. Record the feature and stage keys in the plan, reference the plan and relevant research/specs on each task (`--references`), and name the feature task in the research index. Use paths relative to a Space folder on a collaboration backend; when updating existing backend references, read the task first and pass the full list with its current revision.
3. Link the feature and stage tasks to the coordinating chat (`clowdy task link <key>`). Follow [threads](threads.md) to link delegated stages to their working chats and record their checkout via task locations. If a worker uses another checkout, tell it where the current plan lives.<!-- skill:workflows --> For a workflow, pass the stage key and plan, tell an implementing worker to link the stage task from its chat, and record the run ID on the stage task.<!-- /skill -->
4. Write each task as a checkable outcome (result, verification, ownership and constraints) using `- [ ]` checklists for steps inside a stage. Keep plan, statuses, links and comments current as stages move or change scope; if all remaining work waits on the user, mark the feature Blocked as well and clear the label once a stage can proceed.

## Keep the board useful

- Use the project's real statuses: park deferred ideas outside the current run in Backlog (`--status backlog`) so Autopilot does not start them; move active work to In progress when started, Review when ready, Done after verification and review, and back to In progress on failure. Cancel dropped work with a reason.
- **Claims:** claim exclusive ownership with `clowdy task claim <key>` and release unfinished work with `clowdy task release <key>`.
- **Archive:** archive only when the user says the work is finished and will not be revisited (`clowdy task archive <key>` archives a closed task and its children; `clowdy task list --archived` lists the archive; `clowdy task get` reads archived tasks; `clowdy task unarchive <key>` restores one). Never archive open work without `--cancel` and a reason you tell the user.
- Run `clowdy task --help` or `clowdy task <command> --help` for space-specific options. When resuming, read the feature task's children to reuse existing stages even if closed.

## Task locations

Record the absolute checkout path with `clowdy task location-add` (plus pull request URL when available). Run it from the working chat in a backend-linked space; pass the working chat ID explicitly in a local space. Multiple locations may coexist. Read IDs with `clowdy task get`, update with `clowdy task location-update`, and drop obsolete ones with `clowdy task location-remove`.

A task can have several assignees, people and AI roles of the Organization: find them with `clowdy task assignees`, set them with `--assignees`, or change the list with `--add-assignees` and `--remove-assignees` on `clowdy task update`. Assigning a role starts no agent by itself, only an automation whose trigger names it. Upload or remove attachments with `clowdy task attach <key> <path>` and `clowdy task detach <key> <file>`. Task writes return short receipts; pass `--json` only when you need the full payload.
