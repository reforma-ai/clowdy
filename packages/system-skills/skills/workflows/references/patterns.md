# Workflow patterns

Complete short scripts for the shapes that pay. Each one validates with `clowdy workflow validate`; take the nearest, change the prompts and the `args`, and validate again. The format and every option are in [authoring](authoring.md); how to start and read a run is in [runs](runs.md). All of them follow the same habits: every call has a `label`, a call whose result the script reads has a `schema`, a call you can lose sits in `pipeline` or `parallel`, no number is a guess (the bound is in the script and in `log`), and a worker's "ok" is a claim that the script carries along with its evidence.

| Job | Pattern |
| --- | --- |
| Review in several dimensions, with every finding checked | 1. Pipeline, then a check per finding |
| The same read or question over many places, one answer | 2. Fan-out, then one synthesis |
| Several designs or fixes, one chosen | 3. Attempts, then a judge panel |
| Build, test, lint, probe: in order, stop at the first failure | 4. A gate |
| Discovery of unknown size | 5. Loop until dry |
| The same change in many files | 6. Writers in worktrees |
| A run that failed in the middle | 7. Resume |

## 1. Pipeline, then a check per finding

Each dimension is reviewed on its own. The findings are put together and deduplicated once (the only barrier), and each is then checked by a call told to refute it, so what comes out is fewer and truer.

```js
export const meta = {
    name: 'review-change',
    description: 'Review a change in several dimensions and check every finding',
    phases: [{ title: 'Review', detail: 'One reviewer per dimension' }, { title: 'Check', detail: 'One call per finding tries to refute it' }],
    inputSchema: {
        type: 'object',
        properties: {
            change: { type: 'string', description: 'What to review, for example a branch compared with main' },
            dimensions: { type: 'array', items: { type: 'string' } },
        },
        required: ['change', 'dimensions'],
    },
};

const MAX_FINDINGS = 20;
const finding = {
    type: 'object',
    properties: {
        file: { type: 'string' },
        line: { type: 'integer' },
        claim: { type: 'string', description: 'What is wrong, in one sentence' },
    },
    required: ['file', 'claim'],
};

const reviews = await pipeline(args.dimensions, dimension =>
    agent(`Review ${args.change} for ${dimension} problems only. Report each problem with its file and line. Report nothing you cannot point to, and do not change any file.`, {
        label: `review ${dimension}`,
        phase: 'Review',
        role: 'review',
        schema: { type: 'object', properties: { findings: { type: 'array', items: finding } }, required: ['findings'] },
    })
);

// One barrier: the same finding from two dimensions is checked once.
const seen = new Set();
const unique = [];
for (const review of reviews.filter(Boolean)) {
    for (const item of review.findings) {
        const key = `${item.file}:${item.line ?? ''}`;
        if (!seen.has(key)) {
            seen.add(key);
            unique.push(item);
        }
    }
}
if (unique.length > MAX_FINDINGS) log(`checking the first ${MAX_FINDINGS} of ${unique.length} findings; the rest are left out`);
const toCheck = unique.slice(0, MAX_FINDINGS);

const verdicts = await parallel(toCheck.map((item, index) => () =>
    agent(`Someone claims: "${item.claim}" (${item.file}, line ${item.line ?? 'unknown'}) in ${args.change}. Try to refute it: read the code, run a command or a test if that settles it. Confirm only what you reproduced or can point to in the code.`, {
        label: `check #${index}`,
        phase: 'Check',
        role: 'review',
        schema: {
            type: 'object',
            properties: { verdict: { type: 'string', enum: ['confirmed', 'refuted'] }, evidence: { type: 'string' } },
            required: ['verdict', 'evidence'],
        },
    })
));

return {
    confirmed: toCheck.flatMap((item, index) => (verdicts[index]?.verdict === 'confirmed' ? [{ ...item, evidence: verdicts[index].evidence }] : [])),
    refuted: toCheck.filter((item, index) => verdicts[index]?.verdict === 'refuted').length,
    unchecked: toCheck.filter((item, index) => verdicts[index] === null).length + (unique.length - toCheck.length),
};
```

Start it with `--args '{"change":"the branch against main","dimensions":["correctness","security","tests","docs"]}'`. Calls: the dimensions plus one per finding, at most 4 + 20 here.

## 2. Fan-out, then one synthesis

Independent readers return the same small shape; one call combines them. A reader that fails leaves a gap the result names, not a hole.

```js
export const meta = {
    name: 'survey-subsystems',
    description: 'Read each subsystem in parallel and write one synthesis',
    phases: [{ title: 'Read' }, { title: 'Synthesise' }],
};

const reads = await parallel(args.subsystems.map(name => () =>
    agent(`Read the ${name} subsystem and answer: ${args.question}. Cite files. Change nothing.`, {
        label: `read ${name}`,
        phase: 'Read',
        role: 'research',
        schema: {
            type: 'object',
            properties: {
                answer: { type: 'string', description: 'At most 10 lines' },
                files: { type: 'array', items: { type: 'string' } },
            },
            required: ['answer', 'files'],
        },
    })
));

const missing = args.subsystems.filter((name, index) => reads[index] === null);
if (missing.length > 0) log(`no answer for ${missing.join(', ')}`);
const answers = args.subsystems.flatMap((name, index) => (reads[index] === null ? [] : [{ subsystem: name, ...reads[index] }]));

phase('Synthesise');
const synthesis = await agent(`Question: ${args.question}\nAnswers per subsystem, as JSON:\n${JSON.stringify(answers)}\nWrite one synthesis: what they agree on, where they differ, what is still unknown. Do not add facts that are not in the answers.`, {
    label: 'synthesis',
    role: 'research',
});

return { synthesis, missing };
```

## 3. Attempts, then a judge panel

The same task from different angles, then judges that each look at one criterion and pick. The script counts the votes and returns the drafts and the tally; the choice stays yours.

```js
export const meta = {
    name: 'design-panel',
    description: 'Draft a design from several angles and let judges pick one',
    phases: [{ title: 'Draft' }, { title: 'Judge' }],
};

const drafts = await parallel(args.angles.map(angle => () =>
    agent(`Problem: ${args.problem}\nDraft a design from this angle: ${angle}. At most 25 lines: the approach, what changes, the main risk. Do not change any file.`, {
        label: `draft: ${angle}`,
        phase: 'Draft',
        role: 'research',
    })
));

const live = args.angles.flatMap((angle, index) => (drafts[index] === null ? [] : [{ id: index, angle, text: drafts[index] }]));
if (live.length < 2) throw new Error('Fewer than two drafts came back, so there is nothing to compare');

const listing = live.map(draft => `Draft ${draft.id} (${draft.angle}):\n${draft.text}`).join('\n\n');
const votes = await parallel(args.criteria.map(criterion => () =>
    agent(`Problem: ${args.problem}\n\n${listing}\n\nJudge the drafts by ${criterion} only and pick the best one.`, {
        label: `judge: ${criterion}`,
        phase: 'Judge',
        role: 'review',
        schema: {
            type: 'object',
            properties: { pick: { type: 'integer', enum: live.map(draft => draft.id) }, reason: { type: 'string' } },
            required: ['pick', 'reason'],
        },
    })
));

const tally = {};
for (const vote of votes.filter(Boolean)) tally[vote.pick] = (tally[vote.pick] ?? 0) + 1;

return { drafts: live, votes: votes.filter(Boolean), tally, judgesLost: votes.filter(vote => vote === null).length };
```

Three angles and three criteria are 6 calls. Judges that disagree are a result too: report the split and let a person decide.

## 4. A gate: steps in order, stop at the first failure

Fixed steps with a machine-checkable outcome each. The calls are one after another, because a later step is pointless after a failed one; a restart replays the steps that passed and goes on from the one that was running. The steps only read and run, so repeating one is harmless. A step the worker reports as failed (`ok: false`) is still a call that succeeded: its answer is recorded and a resume replays it. So the prompt mentions an attempt number from `args` once it is above 1, which is how you run one step again after you fixed the project, without touching the steps before it.

```js
export const meta = {
    name: 'release-gate',
    description: 'Run each gate step in order and stop at the first one that fails',
    phases: [{ title: 'Gate' }],
};

const attempts = args.attempts ?? {};
const results = [];
for (const step of args.steps) {
    const attempt = attempts[step.name] ?? 1;
    const again = attempt > 1 ? ` This is attempt ${attempt}: the project may have changed, so run it again from scratch.` : '';
    const result = await agent(`Run \`${step.command}\` in the repository root. Do not fix anything. ok is true only when the command exited with status 0. evidence is the command, its exit status and the last 20 lines of its output.${again}`, {
        label: step.name,
        phase: 'Gate',
        role: 'review',
        schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' }, evidence: { type: 'string' } },
            required: ['ok', 'evidence'],
        },
    });
    results.push({ name: step.name, ...result });
    if (!result.ok) break;
}

return {
    passed: results.length === args.steps.length && results.every(result => result.ok),
    results,
    notRun: args.steps.slice(results.length).map(step => step.name),
};
```

`--args '{"steps":[{"name":"build","command":"bun run build"},{"name":"test","command":"bun run test"},{"name":"lint","command":"bun run lint"}]}'`. The `evidence` is what you read afterwards: a `passed: true` is only as good as the output it carries. After a failure, fix the project and resume with the same steps plus `"attempts":{"test":2}`: `build` is replayed, `test` and `lint` run live.

## 5. Loop until dry

For work of unknown size: ask again, telling the worker what is known, until a round finds nothing new. A hard cap bounds the calls, and the result says whether the loop ended dry or at the cap.

```js
export const meta = {
    name: 'find-edge-cases',
    description: 'Look for edge cases round by round until a round finds nothing new',
    phases: [{ title: 'Search' }],
};

const MAX_ROUNDS = 5;
const found = [];
let dry = false;

for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    const known = found.length === 0 ? '(none yet)' : found.map(item => `- ${item}`).join('\n');
    const answer = await agent(`Subject: ${args.subject}\nEdge cases already found:\n${known}\nLook for edge cases that are not in this list. Report only new ones, at most 10, each in one line. Report an empty list when there are none.`, {
        label: `round ${round}`,
        phase: 'Search',
        role: 'research',
        schema: {
            type: 'object',
            properties: { cases: { type: 'array', items: { type: 'string' }, maxItems: 10 } },
            required: ['cases'],
        },
    });
    const fresh = answer.cases.filter(item => !found.includes(item));
    log(`round ${round}: ${fresh.length} new, ${found.length + fresh.length} in all`);
    if (fresh.length === 0) {
        dry = true;
        break;
    }
    found.push(...fresh);
}

if (!dry) log(`stopped at the cap of ${MAX_ROUNDS} rounds with cases still arriving`);

return { cases: found, complete: dry };
```

A round's prompt is built from the earlier rounds' answers, which a replay returns unchanged, so the loop asks the same questions after a restart.

## 6. Writers in worktrees, then the merge by the origin

Many similar units, a known list, one writer per unit, each in a worktree and a branch of its own so that no two overwrite each other. The script returns the branches; it cannot merge them. The merge is yours, after the run.

```js
export const meta = {
    name: 'migrate-files',
    description: 'Migrate each listed file in a worktree of its own and report the branches',
    phases: [{ title: 'Migrate' }],
};

const results = await pipeline(args.files, file =>
    agent(`Migrate ${file} from the old logger to the new one, as described here: ${args.rule}\nChange only that file and its test. Install the dependencies if you need them. Run the tests of that file. Commit with the message "migrate logger in ${file}" unless that is committed already. Answer with your branch name (git branch --show-current), the commit hash, and whether the tests passed.`, {
        label: `migrate ${file}`,
        phase: 'Migrate',
        role: 'code',
        isolation: 'worktree',
        schema: {
            type: 'object',
            properties: {
                branch: { type: 'string' },
                commit: { type: 'string' },
                testsPassed: { type: 'boolean' },
                notes: { type: 'string', description: 'Anything the person merging needs to know' },
            },
            required: ['branch', 'commit', 'testsPassed'],
        },
    })
);

return {
    ready: args.files.flatMap((file, index) => (results[index]?.testsPassed ? [{ file, ...results[index] }] : [])),
    needAttention: args.files.flatMap((file, index) => (results[index] && !results[index].testsPassed ? [{ file, ...results[index] }] : [])),
    failed: args.files.filter((file, index) => results[index] === null),
};
```

After the message that ends the run: merge the branches of `ready` one at a time into your branch with git (`git merge <branch>`), run the project's checks on the combined result after each one or after the last, resolve conflicts keeping both sides' intent, and say what you did not merge and why. The workers' worktrees belong to their chats: leave them to the user. Decide before you start whether the files are disjoint enough to merge without conflicts; if they are not, do not fan out. A restart reruns a writer that was cut off in a new worktree, which does not hold what the first attempt did, so the prompt must make sense from the repository's state alone.

## 7. Resume after a failure

A run fails, for example because the call that writes the report was told something no worker could satisfy. The calls before it finished and are recorded. Fix the script, change nothing before the failed call, and resume: the finished calls are replayed, the failed one and everything after it run live.

```js
export const meta = {
    name: 'summarise-modules',
    description: 'Read three modules, then write one summary of them',
    phases: [{ title: 'Read' }, { title: 'Summarise' }],
};

const notes = await parallel(args.modules.map(name => () =>
    agent(`Read the ${name} module and describe its public interface in five lines. Change nothing.`, { label: `read ${name}`, phase: 'Read', role: 'research' })
));

phase('Summarise');
// The first version asked for "exactly 40 words, and no more than 3 modules named" and a worker kept missing it, so the call failed.
// Resume with only this prompt changed: the three reads above are replayed, this call runs live.
return await agent(`Summarise these module interfaces in one paragraph of about 60 words:\n${notes.filter(Boolean).join('\n---\n')}`, { label: 'summary', phase: 'Summarise' });
```

```bash
clowdy workflow history wfr_... --limit 100          # which call failed, and its error
clowdy workflow run --resume wfr_... --script-file - <<'EOF'
...the edited script...
EOF
```

What a resume replays: a call whose prompt, selection and schema are unchanged and whose every earlier call was replayed too. An edit to the first prompt reruns all that follows; an edit to the last reruns one call. `--resume` without a script takes the old script and `args`, which retries a call that failed as it was (useful after a transient failure that outlasted the retries). A call whose worker answered, even with "it failed", succeeded and is replayed: change what it asks to run it again (pattern 4 shows an attempt number). It is refused when you now work in another folder than the old run did.
