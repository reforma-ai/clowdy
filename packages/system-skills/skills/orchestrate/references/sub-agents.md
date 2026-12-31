# Sub-agents

Load this before handing work to the engine's own sub-agents. Who does what (you, sub-agent or thread), file ownership and where to work are in [threads](threads.md); they apply to sub-agents as written.

## 1. What they are for

An engine sub-agent (when supported and enabled for this agent in Clowdy — Claude's `Agent` tool, Codex's `spawnAgent`; otherwise use a Clowdy thread) runs inside your session and ends with it, also on a daemon restart. Use it for a bounded assignment where a fresh context saves more work than it repeats or independent judgment is needed. Estimate the context it must reload, your handoff and integration work, and the cost of running it yourself. Default to direct work when savings are unclear.

Choose direct work, sub-agents or threads by work and coordination cost. Coordinate overlapping edits and review fixes. Do not hand off a piece whose result you cannot check.

Use fresh context for brief assignments. In Codex, set `fork_turns` to `none` when the tool offers it. In Claude Code, use an ordinary sub-agent; choose a history fork only when the assignment genuinely needs the conversation.

## 2. The prompt

A sub-agent does not load these skills: its prompt must hold everything it needs. That means the question or edit, owned paths, "read-only" or not, paths of settled decisions, and the shape of the answer ("at most 15 lines, with file paths"). It writes no documents; a significant fork goes back to you in its answer.

```text
You are a sub-agent: never ask the user.
Goal: <one sentence, in product terms>.
Question or edit: <what to find out or change>. Read-only: <yes | no>.
Read first: the project guide (AGENTS.md or similar), <relevant project documents>, <code paths>.
Decisions already made: <paths of the settled records, with the reason in a few words>.
Report evidence that contradicts a settled assumption and explain how it affects the result.
Owns: <paths>. Do not edit anything else; report changes needed elsewhere.
Contract with other agents: <endpoint, types, format>.
Run: <needed checks or none until integration; valid evidence to reuse; applicable testing and review limits>. Do not install dependencies, regenerate lockfiles, commit or touch git.
Where: work in <cwd>. Documents, read only: <relevant paths>.
Answer: at most 15 lines: what changed or what you found, with file paths, the commands you ran and their results, open questions.
```

## 3. Results

Read the diff and assess the worker's recorded evidence. Run focused checks only for criteria that need evidence at this boundary and lack a valid result; defer the rest to integration. The integrated gate is yours or one checking thread's, not one per sub-agent. Reuse its partial work. If retrying is cheaper than finishing directly, resume the same agent when supported and give it one focused retry. A new stage, parent turn or interrupted session is not a fresh delegation budget. Sub-agents do not commit: you commit each verified task's own paths.
