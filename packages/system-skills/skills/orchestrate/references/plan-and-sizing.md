# Planning tracked work

Create a task when someone must track, coordinate or resume the work. Chat started from a task: use that task. A quick fix or a question needs no task just for the record.

## Shape the work

- Make each task a useful, checkable outcome. Clear title; describe the result and how to verify it. Add constraints, ownership, context or exclusions when they help whoever comes next. No fixed template.
- Split into tasks when pieces need separate tracking, ordering or ownership. `--parent` groups stages of a larger outcome. A checklist (`- [ ]`) is enough for steps inside a task. A thread or reviewer can work on an existing task; neither automatically needs a new one.<!-- skill:workflows --> Same for a workflow run: its calls are steps of one task, not a task each. [workflows](workflows.md) says when to choose one.<!-- /skill -->
- Point a task at the files and folders it works from (research, plan, spec, code to change) with `--references`, not paths in the description. The user opens each from the task panel, an agent reads them in `clowdy task get`, and a chat started from the task is told where they are. A path is from the main folder, or a full path for another folder or a worktree.
- Use `--depends-on` only when one task truly needs another first. Run independent work together when contracts and file ownership allow; otherwise sequence it. Dependencies record ordering and context, not a hard gate. Check whether the prerequisite is actually available, including when it is in Review or canceled.
- The parent task is the whole, not an automatic dependency on its children. Start ready stages; close the parent only after the whole is verified. The parent chooses direct work or delegation and integrates the result.

## Keep the board useful

Use the project's actual statuses. Move tracked work to In progress when started, Review when ready for review, Done after required checks and review. Failed verification: back to In progress. Cancel dropped work with a reason; record blockers and useful findings on the task. Update plan and dependencies when the work changes.

`clowdy task --help` lists commands; `clowdy task <command> --help` lists options. Search existing tasks before starting tracked work when overlap is possible. Assign a task owner with `clowdy thread spawn --tasks <key>`; a reviewer may read the task for context without being assigned or changing its status.

Use `clowdy task assignees` to find available assignees. Use `clowdy task attach <key> <path>` to add a file and `clowdy task detach <key> <file>` to remove one. Task writes return short receipts. Use the JSON option only when you need the full response.
