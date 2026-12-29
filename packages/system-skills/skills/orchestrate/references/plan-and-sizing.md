# Planning tracked work

Create a task when someone must track, coordinate or resume the work. Chat started from a task: use that task. A quick fix or a question needs no task just for the record.

## Link the plan, tasks, and chats

When preparing a multi-stage delivery plan, set up these links before implementation. The same rule applies when a project workflow supplies the plan and when a quick change grows into several stages.

1. Find an existing feature or epic task and reuse it. Create it if missing. Reuse matching child tasks and create a child with `--parent` for each remaining stage. Use `--depends-on` for real prerequisites between stages.
2. Put the feature key in the plan and its stage key in each stage. Add the plan as a reference on the feature and every stage task. Reference relevant specs, research, and handoffs from the tasks that use them. Keep a durable plan document that a fresh chat can open.
3. Use `clowdy task link <key>` to put the feature and stage tasks in the coordinating chat. Follow the linking instructions in [threads](threads.md) for delegated stages, and record the working chat and checkout as a task location. Include the plan path and task keys in the handoff and the plan summary to the user. If a worker uses a different checkout, tell them which checkout has the current plan.<!-- skill:workflows --> For a workflow, give the worker the stage key and plan, tell an implementing worker to link the stage task from its chat, and record the run ID on the stage task.<!-- /skill -->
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
