# Code review

Examine finished changes for defects and avoidable structure. Review reads the change; [verification](verification.md) runs the result. The chat's Code review setting decides when a separate review is worthwhile ([autopilot](autopilot.md)).

## Who reviews

- **Independent review.** Use a [thread](threads.md) or [sub-agent](sub-agents.md) with the `review` role that did not write the change. One reviewer can cover several compatible stages. Brief it with the diff's scope, intent, settled constraints, expected outcome, existing check evidence, and whether it may edit. Leave out the author's reasoning.
- **Your own change without a separate reviewer.** Apply the audit below yourself and say in the report that you reviewed your own work.
- **Findings-only is the default for a reviewer.** The coordinating chat checks each finding, sends valid ones to the thread that wrote the change, including after it has reported, and confirms the fix. It handles small integration fixes and shared contract changes itself, and records the review result on the stage task and in the plan.

## Scope

1. Paths, symbols or an area named in the request or brief win.
2. A named commit: `git show --stat --patch --no-color <sha>` (or `git diff --no-color <from>..<to>` for a commit range), limited to any named paths.
3. A named branch, tag or pull request: resolve the actual base and head, then run `git diff --no-color <base>...<head>` (three dots), limited to any named paths.
4. Otherwise the uncommitted work: `git status --short`, `git diff --no-color` and `git diff --cached --no-color`. Read untracked files too, since the diffs omit them. In a shared checkout, review only the paths this work owns.
5. No local changes: the files changed in this conversation, else `git show --stat --patch --no-color HEAD`.

The diff is where the review starts. Follow it into affected callers and owners, and leave unrelated subsystems, older debt and other people's changes alone.

## Understand first

Read the diff, then its callers, dependencies and tests. Trace the changed flow from input through storage to output. When a signature, return value or behavior changes, check every caller, including unchanged code. Take expected data size, concurrency and process count from docs and config, and state any load assumption that affects a finding.

## Audit, in this order

1. **Correctness.** Wrong results, crashes, edge cases, broken callers. When a fix covers one caller, check whether the shared owner needs it.
2. **Safety.** Input validation, authorization, injection, secrets. Swallowed errors, partial writes, wrong write order, missing atomicity. A retryable write must survive duplicate delivery and a restart halfway without repeating its side effect.
3. **Load and speed.** Races, work repeated in every process, growing memory, queries per item, costly loops. Before adding a lock, ask whether the state needs sharing at all; where it does, make write ownership explicit. Report demonstrated costs at expected load, not speculative ones.
4. **Reuse.** Search for an existing version of each new helper, component or copied pattern. If one does the job, call it. For duplicates in scope, keep the better one, move its callers and delete the other.
5. **Smell.** Pass-throughs, wrappers around wrappers, needless markup, one-off barrels, logic outside the module that owns it. Prefer data shapes that rule out invalid states over scattered checks. Parse external data once, at its boundary.
6. **Orphans.** Imports, locals, helpers, exports, files or commented-out blocks that this change made dead. Search real uses, including dynamic imports and string paths, before deleting. An export that outside consumers may use needs a decision. Leave older dead code.
7. **Tests in scope.** Risky new branches, parsers, authorization and writes need focused tests through the interface consumers use. Flag tests that would still pass with the behavior broken, and never reshape production code to suit a weak test.<!-- skill:testing --> Read clowdy:testing and apply its keep-or-drop rules and hostile cases to every added or changed test.<!-- /skill -->

## Judge structure

- Weigh nesting, branching, state to hold in mind and jumps between files, not line count.
- Extract for real reuse, a distinct responsibility or domain meaning. Keep a clear straight-line flow together.
- Tie-break: existing helper > inline > new helper. At equal clarity, choose fewer moving parts.
- Pick the smallest change that fully resolves the problem, which may be larger than the smallest edit.
- A structural finding names a concrete benefit, not a style preference. Respect a documented shortcut while its assumptions and limits hold.

## Confirm, then resolve

Before reporting or fixing a defect, establish the input or situation, the path that reaches it and the wrong result. Re-read the code and try to disprove it. Put a concern you cannot confirm under limits as unverified.

- **Findings-only:** report confirmed defects and concrete improvements that fit the stage. Edit nothing.
- **Allowed to edit:** fix the cause, not the symptom. Refactors preserve behavior; fixes restore behavior set by the brief, contracts or tests. Establish the behavior to preserve first, run the checks that cover each fix, and add a focused regression test when warranted or record the gap. If fixes keep failing the same check, question their shared assumption.
- **Either way:** a change that needs a product choice, alters a contract, reaches an unrelated subsystem or cannot be verified safely goes under Needs a decision.

Reuse valid evidence and leave the integrated gate to its owner. Stop once the scoped behavior, safety, load, structure and checks support the change. Finding nothing is a valid result.

## Output

Short plain sentences, most serious first. Assessment is required; include other sections only when they have content. A reviewer thread opens with `Passed:` or `Failed:` and the number of defects.

```markdown
### Assessment
<What the change does, its quality, remaining risks, and whether it needs a broader refactor>

### Findings
- `path:line`: <consequence, and the smallest sufficient fix>

### Fixed
- <what changed and why, when allowed to edit>

### Follow-ups
- <worthwhile improvement outside this scope, why it matters, what to change>

### Needs a decision
- <problem and why it matters, the real options, and your pick>

### Checks and limits
- <commands run with results, load assumptions, what was not checked>
```

Review is complete when confirmed findings are reported. The stage is complete when its required corrections are resolved.
