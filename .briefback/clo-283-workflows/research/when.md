# When a workflow pays off

Snapshot: 2026-11-30. Sources: Anthropic's [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents), [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system), [Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), the Claude Code [subagents page](https://code.claude.com/docs/en/sub-agents) and BB's [Workflows page](https://getbb.app/marketplace/workflows). A research agent read them; the first four were fetched, the subagents page only to its first 100,000 characters. Nothing was run. This page is the evidence behind the orchestrator's rules in `packages/system-skills/skills/orchestrate/references/workflows.md`.

## What the sources say

**Fixed steps with a check between them.** Anthropic's "prompt chaining" fits work that "can be easily and cleanly decomposed into fixed subtasks": each call gets an easier job and code can gate between steps. A workflow is this made durable.

**Independent pieces.** "Parallelization" has two uses: sectioning (independent subtasks at once) and voting (the same task several times, or several reviewers each looking for problems, then combined). Both are fan-out and fan-in in a script.

**Evaluate and refine.** The evaluator-optimizer loop pays when "clear evaluation criteria" exist and "iterative refinement provides measurable value". A script can bound the rounds.

**Breadth beyond one context.** In Anthropic's research system a multi-agent setup (a lead with subagents) beat a single agent by 90.2% on their internal research evaluation. The condition: highly parallel, valuable work that does not fit one context. The lead decided the split there; it was not a scripted pipeline, so the number supports fan-out, not scripts as such.

**Long runs.** The same post says the system could resume from where an error happened, combining the model's adaptability with deterministic safeguards (retries, checkpoints). That is the argument for recorded calls and replay.

**Early "done".** The long-running harness post reports agents declaring work done early, or marking features complete after unit tests without an end-to-end check. A separate verifier step is a remedy the post does not prescribe for multi-agent; it is an inference that a script is a cheap way to make verification unskippable.

## When it is the wrong tool

- Subtasks you cannot list in advance: Anthropic prefers an orchestrator that decides the split (orchestrator-workers), which Clowdy already has as threads.
- Tight dependencies and shared context: most coding. Agents "coordinate and delegate poorly in real time"; keep it in one context or one thread.
- One call is enough: "Optimizing single LLM calls … is usually enough."
- Frequent back-and-forth, quick targeted edits, low latency: stay in the main conversation (Claude Code docs).
- Low-value work: multi-agent pays only when the task is valuable enough for the cost.
- Single versus multiple agents for coding is, by the harness post's own words, unclear.

## Cost

Agents use about 4 times the tokens of a chat; multi-agent systems about 15 times. Token use alone explained 80% of the variance on one benchmark, and Anthropic says multi-agent works mainly because it spends enough tokens: part of any gain is spend. Their effort rule: one agent and 3 to 10 tool calls for a simple fact, 2 to 4 subagents for a comparison, more than 10 for complex research. Every worker also draws on the same subscription limits.

## Where Clowdy's own work fits

These are judgments from the sources and from how Clowdy is used, not measurements.

| Work | Why a workflow | Shape |
| --- | --- | --- |
| Review of a finished change in several dimensions (correctness, security, tests, docs) | Independent lenses and a verifier per finding make "done" checkable and the findings fewer and truer | `pipeline` over dimensions, then `parallel` verifiers with a refuting prompt, a barrier only for the dedupe |
| The same mechanical change in many places (rename, API migration, a doc fix across 30 files) | Many similar units, known list, each result checkable; a restart must not redo finished files | `pipeline` over the list with `isolation: 'worktree'` for writers, then one integration step by the origin |
| Research across many sources or subsystems | Breadth beyond one context; independent reads | `parallel` readers returning a schema, one synthesis call |
| Independent judges on a design | Diversity of approach before committing | N attempts from different angles, a judge panel, a synthesis |
| A long gate (build, test, lint, probe) that must run in order and survive a restart | Fixed steps, checkable outcomes | `agent` per step with `schema: { ok, evidence }`, stop at the first failure |
| Discovery of unknown size (bugs, edge cases) | Loop until nothing new | loop-until-dry with a hard cap and a `log` of what was dropped |

Not a workflow: one bug fix, one feature in one area, an investigation whose next step depends on the last answer, anything the user wants to steer as it goes.

## Rules for the orchestrator

1. Use a workflow when the steps and their order are known before the work starts and each step has an output a machine can check. If the next step depends on judgment about the last, use threads.
2. Use fan-out when the pieces are independent, numerous, and each valuable enough to pay for an agent. Fewer than three pieces: do them yourself or with threads.
3. Add a verifier or an evaluator loop only with a concrete pass-or-fail check (a test, a rubric, a reproduction) and a cap on rounds.
4. Do not split work with tight dependencies or one shared set of files. Where writers must run side by side, give each its own worktree and decide how the branches come back before you start.
5. Count the cost first (calls times the size of one), compare it with one agent doing the job, and use a workflow only when the gain in coverage, confidence or restart safety is worth it. Say the number of calls to the user.
6. A user's ordinary request does not authorize a workflow by itself in BB's rule; in Clowdy the orchestrator may choose one for work of the shapes above, and says so in the plan, since it spends capacity.
7. Run the smallest script that gives the coverage; validate it before it starts; after the start, end the turn: the daemon sends the result.

Limits of this page: no benchmark compares scripted workflows with self-delegating agents for Clowdy's kind of work; the figures are Anthropic's for research tasks.
