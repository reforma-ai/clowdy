# Research

Learn how an area works and leave notes another chat can use. In larger work, Research comes before decisions and stages. A research-only request ends with the findings.

Start from what exists: notes under `.clowdy/work/`, the domain's page in `.clowdy/docs/map/`, the project guide and project documents. Reuse what still holds and refresh only stale or missing evidence. A missing fact that could change a decision or stage is resolved before that decision or stage.

## Run an investigation

1. State the question, its scope and what the answer will decide.
2. Split independent questions. Give a small lookup to a [sub-agent](sub-agents.md), and a substantial question to a [thread](threads.md) with the `research` role. Start independent ones together. Keep a narrow question in this chat.
3. Brief each thread with its question, scope, starting paths and the one topic page it owns. It records its evidence there and reports the answer, the page's path and what it could not establish.
4. Bring the findings together in `index.md`, which only the coordinating chat edits. Reconcile conflicting claims against the source and follow up on gaps that could change a decision.

## Where notes go

```text
.clowdy/work/<slug>/research/
├── index.md
└── <topic>.md
```

`<slug>` is a short kebab-case name for the feature or question. Its plan and handoff use the same folder. A quick answer that nobody will reuse stays in chat.

`index.md` is the map of the research:

- question, scope and short summary
- task key, when the research serves a tracked task
- links to every topic page, and the important files, modules or sources
- practical ways to verify the behavior or result
- open questions, material assumptions, and what was not read or run

Each topic page covers one domain, module, flow or question and makes sense when read alone. Split a part out when a later chat could use it without the rest. Keep narrow research entirely in `index.md`.

Write notes in the project's language, taken from its README, guide and human documents, whatever language the chat uses. Use English when that is unclear.

## Investigate code

1. Read the project guide and follow its rules for exploring code. Treat a page in `.clowdy/docs/map/` as a lead: check its claims against the code before relying on them, and note where it is out of date.
2. Read the relevant README sections, build and deploy config, dependencies and tests. Try the current behavior when practical.
3. Find the entry points, public interfaces, modules and data flow.
4. Follow the important path end to end: where input enters, what validates it, what is stored, what leaves. Include callers, error paths and background work.
5. Record exact paths and symbols with one line on each role, plus constraints, gotchas and existing APIs to reuse.

Go deeper where mistakes cost most: authorization, money, data writes, background jobs, state shared across processes. Stay within the question; research is not an audit.

- **Load.** When performance, concurrency or shared state matters, take expected load and process boundaries from docs and config. Do not judge a design against imagined scale.
- **Reported defect.** Confirm a concrete input or situation, trace the path and explain the consequence with source locations. An unconfirmed concern is an open question.
- **Unused code.** Check callers, tests, config, and dynamic or string references before calling something unused.
- **Documented tradeoff.** Record its reason and limits, so later work can judge whether they still hold.

## Investigate a technology

1. Check the version and setup the project uses.
2. Read current primary documentation and official sources for that version.
3. Find the APIs, limits and constraints that bear on the question.
4. Connect them to the project's files and architecture. Explain what applies here instead of summarizing the technology.
5. Record source links with the date you read them.

## Compare a landscape

1. State the question and the filter that keeps or rejects a candidate.
2. Record what the project already has.
3. Open current primary sources and date the snapshot.
4. Say why each kept option fits, and name rejected options with the reason.
5. End with ranked next moves when the user asked what to adopt or build.

Every item must help answer the question. A catalog does not.

## Topic page

Use only the sections that fit:

```markdown
# <Topic>

## Summary
<What a later chat needs to know>

## How it works
<Behavior or flow>

## Relevant files
- `path/to/file.ts`: role

## Constraints
- <constraint or gotcha>

## Sources
- <primary source, date read>

## Open questions
- <unanswered question>

## Assumptions and limits
- <assumption, path not read, behavior not run>
```

Explain how the pieces connect instead of pasting search results or source code. Separate what you observed from what you inferred.

## Done

A fresh chat can answer these from the notes alone:

1. How does this area work?
2. Where are the important files, modules or sources?
3. What constraints affect the work?
4. How can the result be verified?
5. What is still unknown, assumed or unexamined?

Reference the notes from the tasks that use them. For research-only work, report the takeaway and the path to `index.md`, and add that path to the chat's Outputs.
