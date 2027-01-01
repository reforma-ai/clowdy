# Handoff

Use this when unfinished work moves to a fresh chat. The handoff records where work stopped; the plan, research and tasks keep their own content. A pause in the same chat needs no handoff, and neither does a thread you can resume.

## Write it

1. **Recover the state.** Reopen the plan, research, tasks and any earlier handoff. Check them against the checkout, `git status`, recent commits and `clowdy thread list`.
2. **Settle running work.** Let active threads finish or stop them. The fresh chat can read them with `clowdy chat read <id>` but cannot steer them, because they stay below this chat. Record each one's chat ID, checkout, branch, unfinished changes and evidence, so its stage can be reassigned without redoing work.
3. **Bring the records up to date.** Update the plan. Set each task's status, dependencies, references and [location](plan-and-sizing.md#task-locations) to match reality, and comment with what remains. Release claims this chat holds on unfinished tasks with `clowdy task release <key>`.
4. **Find what is next.** Check the real state of dependencies, then list the ready stages and the blockers.
5. **Write** `.clowdy/work/<slug>/handoff.md` in the feature's existing folder, replacing an older handoff.
6. **Share it.** Reference it from the feature task, add it to the chat's Outputs, and tell the user its path and what to attach to the fresh chat.

Point at paths instead of pasting diffs or specifications. Leave out secrets. If the fresh chat will use another checkout, say which checkout and branch hold the work and these files, and what is uncommitted.

## File

```markdown
# Handoff: <slug>

> Next chat: read this file, then the plan, research and tasks it names. Link the tasks to your chat and check this record against the checkout before you choose the next ready stage.

## Context

- Plan: <path>
- Research: <index and relevant pages>
- Tasks: <feature and stage keys>
- Coordinating chat: <chat ID>
- Checkout: <absolute path and branch>
- Scope: <authorized work, and delivery limits the user set>
- Decisions: <where they are recorded, plus any not in the plan yet>

## Current work

### <Stage title, key and progress>

- Changes: <paths, commits or pull request; what is uncommitted>
- Review: <findings and their resolution, or pending>
- Checks: <results, limits and what is pending>
- Remaining: <work and blockers>
- Dead ends: <discarded approach and why>
- Worked on by: <thread's chat ID, checkout and branch>

## Next work

### <Ready stage title and key>

- Done when: <criterion>
- Start with: <research, grill, plan, implementation, review or verification>
```

Repeat the stage blocks as needed and omit empty lines.

## Cold-read check

Read the handoff and its references as a chat that has seen nothing else. It must be able to tell where work stopped, which decisions apply, what was verified, where unfinished changes live, who worked on each active stage and what is ready next. Fix each gap in the document that owns the fact.

## Resume from one

Read the handoff, plan, research and tasks. Link the tasks to this chat with `clowdy task link <key>` and record its checkout as a task location. Reconcile the record with the current code, then continue with the next ready stage. Give a reassigned stage's new thread the earlier context, changes and evidence.
