# Planning tracked work

Create a task when someone must track, coordinate or resume the work. Chat started from a task: use that task. A quick fix or a question needs no task just for the record.

Save a plan when work has several stages, dependencies that are easy to miss, or a likely handoff. Compact work keeps its settled decisions in the chat. Start from current [research](research.md) and the **Settled** decisions of [grill](grill.md), and resolve facts or decisions that could change a stage before slicing.

A request for a plan only always produces one and stops there. Create its tasks when the user or project wants them tracked, in Backlog so Autopilot does not start the stages before the user does.

## Write the plan

Update the existing plan when there is one. Otherwise write `.clowdy/work/<slug>/plan.md`, beside the feature's research.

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

- Commit to one approach. Leave no menu, TBD, "handle edge cases" or "similar to Stage 1".
- **Depends on** lists real prerequisites without cycles, numbered before the stages that need them.
- **Read** names what a worker needs besides the plan and the files it edits: contracts, neighboring code, map and research pages, each with its reason, or `None`. **Decisions**, the stage text and **Read** together stay within roughly 8,000 tokens. Above that, narrow **Read** first, then consider splitting the stage.
- **Files** lists edits. A `create` line names the existing file it cannot join and why. A one-call helper, pass-through or barrel belongs at its call site instead.
- Every path exists or is marked `create`.

## Slice into stages

- Slice by outcome, dependency and reviewability, not by file count. Each stage reaches one coherent, checkable outcome and leaves the repository consistent. It need not ship alone.
- Never add temporary production mocks, adapters or scaffolding just to make an intermediate stage work. If a split needs them, combine the stages.
- Substantial work in distinct areas, such as backend and frontend, normally gets separate stages. Combine areas when one part is minor or the two are clearer to review together.
- Give a foundation its own stage only when something else can use it, it reduces real risk, or it needs separate verification.
- Split a stage that holds distinct outcomes, independent architectural decisions, very different verification, or more context than one reliable pass can hold.
- For risky repetitive work, finish, review and verify one pilot before starting the rest. Then run independent targets in parallel.

## Check the plan

Map each settled decision to a stage or **Out of scope**, and each material assumption to **Assumptions**. Then cold-read one stage as an agent that never saw this chat: from **Decisions**, the stage text, **Read**, **Files** and **Verify** alone, can it start, and can it tell when it is done? Fill each gap with the missing fact, not with more explanation.

Give the user the plan's path and add it to the chat's Outputs.

## Link the plan, tasks, and chats

When preparing a multi-stage delivery plan, set up these links before implementation. The same rule applies when a project workflow supplies the plan and when a quick change grows into several stages.

1. Find an existing feature or epic task and reuse it. Create it if missing. Reuse matching child tasks and create a child with `--parent` for each remaining stage. Use `--depends-on` for real prerequisites between stages.
2. Put the feature key in the plan and its stage key in each stage. Add the plan as a reference on the feature and every stage task. Reference relevant specs, research, and handoffs from the tasks that use them. Name the feature task in the research index.
3. Use `clowdy task link <key>` to put the feature and stage tasks in the coordinating chat. Follow the linking instructions in [threads](threads.md) for delegated stages, and record the working chat and checkout as a task location. Include the plan path and task keys in the [handoff](handoff.md) and the plan summary to the user. If a worker uses a different checkout, tell them which checkout has the current plan.<!-- skill:workflows --> For a workflow, give the worker the stage key and plan, tell an implementing worker to link the stage task from its chat, and record the run ID on the stage task.<!-- /skill -->
4. The coordinating chat tracks the whole plan, assigns stages, and integrates and verifies their results. The thread assigned to a stage keeps responsibility for its implementation and task updates. Send clarifications, review fixes, and remaining work to that thread, and resume it after a pause. Reassign with the plan and prior evidence if the thread is unavailable.
5. Update the plan, task status, and links as stages start, finish, or change scope. Keep the feature In progress while stages remain, and close it once the complete outcome is verified. Record decisions, checks, and blockers on the relevant tasks so the next chat can resume from them. If all remaining work depends on user input, mark the feature Blocked as well. Remove that label as soon as a stage can proceed.

## Shape the work

- Make each task a useful, checkable outcome. Clear title; describe the result and how to verify it. Add constraints, ownership, context or exclusions when they help whoever comes next. No fixed template.
- Use a checklist (`- [ ]`) for steps inside a stage task. A thread or reviewer can work on the existing stage task.<!-- skill:workflows --> A workflow's calls can run steps within an existing stage task. [workflows](workflows.md) says when to choose one.<!-- /skill -->
- Set task document links with `--references`. Use paths relative to a Space folder on a collaboration backend. Record the actual checkout in the task location and handoff. When updating existing backend references, read the task first and send the full list with its current revision to preserve other references. Check the update command's help for the revision option.
- Use `--depends-on` only when one task truly needs another first. Run independent work together when contracts and file ownership allow; otherwise sequence it. Dependencies record ordering and context, not a hard gate. Check whether the prerequisite is actually available, including when it is in Review or canceled.
- The parent task is the whole, not an automatic dependency on its children. Start ready stages; close the parent only after the whole is verified. The parent chooses direct work or delegation and integrates the result.

## Keep the board useful

Use the project's actual statuses. Park deferred ideas and future follow-up tasks outside the current run in Backlog (`--status backlog`) rather than To do so they stay out of work in flight and do not trigger Autopilot continuation. Move active tracked work to In progress when started, Review when ready for review, Done after required checks and review. Failed verification: back to In progress. Cancel dropped work with a reason; record blockers and useful findings on the task. Update plan and dependencies when the work changes.

`clowdy task --help` lists commands. `clowdy task <command> --help` lists the options for the current space. Search existing tasks before starting tracked work when overlap is possible. Read the feature task's children when resuming to reuse existing stages even if they are closed.

## Task locations

Record the absolute checkout path with `clowdy task location-add` and include the pull request URL when available. Check the command's help in the current space. Run it from the working chat in a backend-linked space, which takes the chat from the caller. In a local space, supply the working chat ID explicitly. Several current locations may coexist. Read location IDs with `clowdy task get`, change a location with `clowdy task location-update`, and drop an obsolete one with `clowdy task location-remove`.

Use `clowdy task assignees` to find available assignees. Use `clowdy task attach <key> <path>` to add a file and `clowdy task detach <key> <file>` to remove one. Task writes return short receipts. Use the JSON option only when you need the full response.
