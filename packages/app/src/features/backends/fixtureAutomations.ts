import {
    AUTOMATION_CLOSE_AFTER_MS,
    type AutomationAnswer,
    type AutomationAnswerCopy,
    type AutomationDetail,
    type AutomationDocument,
    type AutomationPlace,
    type AutomationRefusal,
    type AutomationRunDetail,
    type AutomationRunListItem,
    type AutomationRunStepCopy,
    type AutomationRunTask,
    type AutomationStepState,
    type AutomationsRevision,
    type AutomationTrigger,
    type AutomationUsage,
    type AutomationValidationIssue,
    type AutomationVersionDetail,
    type AutomationWaitingItem,
    type AutomationWaitingList,
    type BackendMachineView,
    changesBetween,
    flattenAutomationSteps,
    isAgentStep,
    isScriptStep,
    isTerminalAutomationRunState,
    type StreamItem,
    type StreamItemBody,
    validateAutomationDocument,
} from '@clowdy/protocol';

import { FIXTURE_SHOT_PREFIX } from '../../daemon/fixtureScreenshot';

import type { BackendRequest, BackendResponse } from '../../bridge/backends';

/**
 * The automations of the fixture Space, with the routes of `AutomationStoreRoutes` and the way to the device of a run. What the page shows is set by its address:
 * `&automations=empty | offline | no-access | member | conflict | loading`.
 */
export type FixtureAutomationsMode = 'full' | 'empty' | 'offline' | 'no-access' | 'member' | 'conflict' | 'loading';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const MAX = { kind: 'person', userId: 'user_max', name: 'Max' } as const;
const ANNA = { kind: 'person', userId: 'user_anna', name: 'Anna' } as const;

interface Stored {
    id: string;
    versions: AutomationVersionDetail[];
    enabled: boolean;
    nextRunAt?: number;
    createdAt: number;
}

interface StoredRun extends AutomationRunDetail {
    items?: Record<string, StreamItem[]>;
    logs?: Record<string, string>;
}

const where = { device: 'Studio Mac', folder: 'website' };

const UPKEEP: AutomationDocument = {
    name: 'Nightly upkeep',
    description: 'Updates dependencies, fixes what breaks and opens one pull request',
    triggers: [{ type: 'schedule', days: ['mon', 'tue', 'wed', 'thu', 'fri'], at: '03:00', timezone: 'Europe/Madrid' }],
    where,
    work: { ask: false, tests: true, review: { code: true, visual: false }, result: 'pull request' },
    flow: [
        {
            agent: 'upkeep',
            name: 'Update and fix',
            do: 'Update the dependencies, run the tests and fix what breaks. Leave major versions for a person.',
        },
    ],
};

const TASK: AutomationDocument = {
    name: 'Build a feature',
    description: 'From a plan to a reviewed pull request',
    triggers: [{ type: 'manual' }],
    where: { ...where, checkout: 'new worktree' },
    work: { ask: true, tests: true, review: { code: true, visual: true }, result: 'pull request' },
    limits: { run_minutes: 480 },
    flow: [
        { agent: 'plan', name: 'Plan', role: 'Research', do: 'Read the task and the code, and write a plan.' },
        { agent: 'build', name: 'Build', role: 'Code', do: 'Build it by the plan. Commit each finished part.' },
        {
            id: 'checks',
            parallel: [
                { agent: 'review', name: 'Code review', role: 'Review', thread_of: 'build', do: 'Review the changes.' },
                {
                    agent: 'visual',
                    name: 'Visual review',
                    role: 'Design',
                    thread_of: 'build',
                    do: 'Look at each screen in light and dark.',
                },
                [
                    { script: 'install', name: 'Install', run: 'bun install --frozen-lockfile' },
                    { script: 'tests', name: 'Tests', run: 'bun run test', if_fails: { tell: 'build' } },
                ],
            ],
        },
        { agent: 'finish', name: 'Fix and open a pull request', continue: 'build', do: 'Fix what the reviews found.' },
    ],
};

const RELEASE: AutomationDocument = {
    name: 'Release notes',
    triggers: [{ type: 'manual' }, { type: 'schedule', days: ['fri'], at: '16:30', timezone: 'Europe/Madrid' }],
    where,
    work: { result: 'commit' },
    flow: [
        { script: 'collect', name: 'Collect commits', run: 'git log --since="7 days ago" --oneline > notes.txt' },
        { agent: 'write', name: 'Write the notes', do: 'Write release notes from notes.txt.' },
    ],
};
const RELEASE_CHANGED: AutomationDocument = {
    ...RELEASE,
    work: { result: 'pull request' },
    flow: [
        RELEASE.flow[0]!,
        {
            agent: 'write',
            name: 'Write the notes',
            do: 'Write release notes from notes.txt for people, not for developers.',
        },
        {
            id: 'langs',
            parallel: [
                { agent: 'es', name: 'Spanish', thread_of: 'write', do: 'Translate the notes into Spanish.' },
                { agent: 'ru', name: 'Russian', thread_of: 'write', do: 'Translate the notes into Russian.' },
            ],
        },
    ],
};

/** A new one that an agent wrote and nobody has confirmed. */
const TRIAGE: AutomationDocument = {
    name: 'Morning triage',
    triggers: [{ type: 'schedule', every: { hours: 48 } }, { type: 'manual' }],
    where,
    flow: [
        { script: 'issues', name: 'Read new issues', run: 'gh issue list --json number,title > issues.json' },
        { agent: 'triage', name: 'Sort them', do: 'Read issues.json and say what has to be done today.' },
    ],
};
const LONG: AutomationDocument = {
    name: 'Weekly check of every external link and every picture in the documentation of the website and the blog',
    triggers: [{ type: 'schedule', every: { hours: 168 } }],
    where: { device: 'Build box with a very long name in the basement', folder: 'website' },
    flow: [
        {
            agent: 'links',
            name: 'Look for links and pictures that do not open any more in all of the languages of the site',
            do: 'Open each link.',
        },
    ],
};

const BIG: AutomationDocument = {
    name: 'Move the blog',
    triggers: [{ type: 'manual' }],
    where,
    flow: [
        ...Array.from({ length: 6 }, (_, index) => ({
            agent: `part-${index + 1}`,
            name: `Part ${index + 1}`,
            do: `Move part ${index + 1} of the blog.`,
        })),
        {
            id: 'wide',
            parallel: Array.from({ length: 5 }, (_, lane) =>
                Array.from({ length: 4 }, (_, index) =>
                    index % 2 === 0
                        ? {
                              agent: `lane-${lane + 1}-${index + 1}`,
                              name: `Section ${lane + 1}.${index + 1}`,
                              do: 'Move it.',
                          }
                        : {
                              script: `lane-${lane + 1}-${index + 1}`,
                              name: `Check ${lane + 1}.${index + 1}`,
                              run: 'bun test',
                          }
                )
            ),
        },
        ...Array.from({ length: 4 }, (_, index) => ({
            script: `last-${index + 1}`,
            name: `Last check ${index + 1}`,
            run: 'bun run check',
        })),
    ],
};

/** Starts from tasks only. The label `Old site` is gone from the board. */
const FROM_TASKS: AutomationDocument = {
    name: 'Task to pull request',
    triggers: [
        {
            type: 'task',
            when: {
                status: ['Todo', 'In progress'],
                labels: ['Design', 'Old site'],
                priority: ['urgent', 'high'],
                assignees: ['Ana', 'Review'],
            },
        },
    ],
    where: { ...where, chat: 'same' },
    flow: [{ agent: 'work', name: 'Do the task', do: 'Do the task and open a pull request.' }],
};
/** Both starts of a connected service. */
const FROM_GITHUB: AutomationDocument = {
    name: 'Review pull requests',
    triggers: [
        { type: 'event', connection: 'acme', on: 'opened', when: { base: ['main'] } },
        {
            type: 'event',
            connection: 'acme',
            on: 'tagged',
            who_can_start: { people: [{ id: '583231', name: 'octocat' }] },
        },
    ],
    where: { ...where, chat: 'same' },
    flow: [{ agent: 'review', name: 'Review', do: 'Read the changes and comment on what is wrong.' }],
};
const LANDING: AutomationRunTask = { id: 'task_1', key: 'WEB-1', title: 'Redesign the landing page' };

const nextOf = (triggers: AutomationTrigger[], now: number): number | undefined => {
    const schedule = triggers.find(trigger => trigger.type === 'schedule');
    if (!schedule) return undefined;
    if ('every' in schedule)
        return now + ('hours' in schedule.every ? schedule.every.hours * HOUR : schedule.every.minutes * MINUTE) / 2;
    if ('once' in schedule) return Date.parse(schedule.once) || undefined;
    return now + 9 * HOUR;
};

const usage = (output: number): AutomationUsage => ({
    inputTokens: output * 60,
    cacheReadTokens: output * 54,
    outputTokens: output,
    costUsd: output * 0.00009,
});

/** The Organization lets the App do everything but merge. */
const warningsOf = ({ work }: AutomationDocument) =>
    work?.result === 'merge'
        ? [{ path: 'work.result', code: 'result_merge_not_allowed', message: 'It is not allowed to merge here' }]
        : [];

export function fixtureAutomations({
    spaceId,
    machines,
    mode = 'full',
}: {
    spaceId: string;
    machines: readonly Pick<BackendMachineView, 'id' | 'name' | 'online'>[];
    mode?: FixtureAutomationsMode;
}) {
    const now = Date.now();
    const isAdmin = mode !== 'member';
    let revision = { automations: 1, runs: 1 };
    let ids = 0;
    const automations: Stored[] = [];
    const runs: StoredRun[] = [];

    const seed = (
        id: string,
        documents: AutomationDocument[],
        verified: number,
        rest: Partial<Stored> = {}
    ): Stored => {
        const stored: Stored = {
            id,
            enabled: true,
            createdAt: now - 20 * DAY,
            versions: documents.map((document, index) => ({
                version: index + 1,
                savedAt: now - (documents.length - index) * 3 * DAY + 2 * DAY,
                savedBy: index === 0 ? MAX : { kind: 'agent', userId: 'user_anna', name: 'Anna' },
                document,
                ...(index < verified && { verifiedAt: now - 2 * DAY, verifiedBy: { userId: 'user_max', name: 'Max' } }),
            })),
            ...rest,
        };
        automations.push(stored);
        return stored;
    };

    const placeOf = (document: AutomationDocument): AutomationPlace | undefined => {
        const machine = machines.find(({ name }) => name === document.where?.device);
        return machine && { machineId: machine.id, machineName: machine.name, folderName: document.where?.folder };
    };
    const verifiedOf = (stored: Stored) => stored.versions.filter(version => version.verifiedAt !== undefined).at(-1);

    const problemsOf = (document: AutomationDocument): AutomationValidationIssue[] =>
        validateAutomationDocument(document, {
            requireDevice: true,
            resolvers: {
                device: name => {
                    const machine = machines.find(item => item.name === name);
                    return machine ? { status: 'ok', id: machine.id } : { status: 'missing' };
                },
                role: name =>
                    ['default', 'research', 'code', 'review', 'advisor', 'design'].includes(name.toLowerCase())
                        ? { status: 'ok', id: name.toLowerCase() }
                        : { status: 'missing' },
            },
        }).errors;

    const detailOf = (stored: Stored): AutomationDetail => {
        const { document, version, savedAt, savedBy } = stored.versions.at(-1)!;
        const verified = verifiedOf(stored);
        const place = placeOf(document);
        const lastRun = runs
            .filter(run => run.automation.id === stored.id)
            .sort((a, b) => b.createdAt - a.createdAt)[0];
        const problem = verified?.version !== version ? 'not_verified' : place ? undefined : 'device_missing';
        return {
            id: stored.id,
            spaceId,
            name: document.name,
            ...(document.description && { description: document.description }),
            enabled: stored.enabled,
            version,
            verifiedVersion: verified?.version ?? null,
            triggers: document.triggers,
            ...(place && { place }),
            ...(problem && { problem }),
            nextRunAt: stored.enabled && !problem ? (nextOf(document.triggers, now) ?? null) : null,
            ...(lastRun && {
                lastRun: {
                    id: lastRun.id,
                    state: lastRun.state,
                    createdAt: lastRun.createdAt,
                    ...(lastRun.finishedAt && { finishedAt: lastRun.finishedAt }),
                },
            }),
            createdAt: stored.createdAt,
            updatedAt: savedAt,
            updatedBy: savedBy,
            document,
            versions: stored.versions.map(({ document: _, ...info }) => info).reverse(),
            changes: verified?.version === version ? [] : changesBetween(verified?.document, document),
            problems: problemsOf(document),
            warnings: warningsOf(document),
        };
    };
    const itemOf = (stored: Stored) => {
        const { document: _d, versions: _v, changes: _c, problems: _p, warnings: _w, ...item } = detailOf(stored);
        return item;
    };

    /** A run of an automation with its first steps in the states given and the rest waiting for their turn. */
    const makeRun = (
        stored: Stored,
        states: AutomationStepState[],
        { startedAgo = 0, ...rest }: Partial<StoredRun> & { startedAgo?: number } = {}
    ): StoredRun => {
        const { document, version } = stored.versions.at(-1)!;
        const createdAt = now - startedAgo;
        const machine = machines.find(({ name }) => name === document.where?.device) ?? machines[0]!;
        const id = rest.id ?? `run_${++ids}`;
        const steps = flattenAutomationSteps(document.flow).map(({ id: stepId, kind, name }, index) => {
            const state = states[index] ?? 'pending';
            const hasStarted = state !== 'pending' && state !== 'skipped';
            const hasEnded = state === 'succeeded' || state === 'failed' || state === 'cancelled';
            return {
                stepId,
                kind,
                ...(name && { name }),
                state,
                attempts: hasStarted ? 1 : 0,
                ...(kind === 'agent' &&
                    hasStarted && { chatId: `chat_${id}_${stepId}`, usage: usage(18_000 + index * 4_000) }),
                ...(kind === 'script' && hasEnded && { exitCode: state === 'succeeded' ? 0 : 1 }),
                ...(hasStarted && { startedAt: createdAt + index * 4 * MINUTE }),
                ...(hasEnded && { finishedAt: createdAt + (index + 1) * 4 * MINUTE - 20_000 }),
                ...(state === 'succeeded' && kind === 'agent' && { result: 'Done. Each part is in its own commit.' }),
            } satisfies AutomationRunStepCopy;
        });
        const working = steps.flatMap((step, index) =>
            ['running', 'waiting_user', 'retrying'].includes(step.state)
                ? [{ stepId: step.stepId, ...(step.name && { name: step.name }), index }]
                : []
        );
        const total = steps.reduce((sum, step) => sum + ('usage' in step ? (step.usage?.outputTokens ?? 0) : 0), 0);
        const run: StoredRun = {
            id,
            spaceId,
            automation: { id: stored.id, name: document.name, version },
            state: 'running',
            trigger: document.triggers.some(({ type }) => type === 'schedule')
                ? { type: 'schedule', at: createdAt }
                : { type: 'manual', at: createdAt, by: MAX },
            device: { machineId: machine.id, name: machine.name, online: machine.online },
            stepsTotal: steps.length,
            stepsDone: steps.filter(step => step.state === 'succeeded' || step.state === 'skipped').length,
            currentSteps: working,
            pullRequests: [],
            ...(total > 0 && { usage: usage(total) }),
            git: 'organization',
            workMs: Math.min(startedAgo, steps.filter(step => step.attempts > 0).length * 4 * MINUTE),
            createdAt,
            startedAt: createdAt + 9_000,
            reportedAt: now,
            revision: 1,
            projectId: 'project_fixture',
            document,
            steps,
            answers: [],
            ...rest,
        };
        runs.push(run);
        return run;
    };

    const question = {
        questionId: 'question_1',
        title: 'How should old links behave?',
        questions: [
            {
                id: 'q1',
                prompt: 'The new addresses differ from the old ones. What happens to the old ones?',
                options: ['Redirect them', 'Show a page that says it moved'],
            },
        ],
    };

    if (mode !== 'empty') {
        const upkeep = seed('auto_upkeep', [UPKEEP], 1);
        const task = seed('auto_task', [TASK, { ...TASK, description: 'From a plan to a reviewed pull request' }], 2);
        const release = seed('auto_release', [RELEASE, RELEASE_CHANGED], 1, { enabled: false });
        seed('auto_triage', [TRIAGE], 0, { enabled: false }).versions[0]!.savedBy = { ...MAX, kind: 'agent' };
        seed('auto_links', [LONG], 1);
        const big = seed('auto_big', [BIG], 1, { enabled: false });

        const fromTasks = seed('auto_from_tasks', [FROM_TASKS], 1);
        const fromGitHub = seed('auto_from_github', [FROM_GITHUB], 1);
        const reviewed = makeRun(fromGitHub, ['succeeded'], {
            id: 'run_of_fork',
            startedAgo: 3 * HOUR,
            state: 'succeeded',
            finishedAt: now - 3 * HOUR + 4 * MINUTE,
            result: 'Two findings, both in the comment.',
            trigger: {
                type: 'event',
                at: now - 3 * HOUR,
                event: {
                    service: 'github',
                    connection: 'acme',
                    on: 'tagged',
                    by: 'octocat',
                    text: '@clowdy please review',
                    subject: { title: 'Fix the login on Mondays', url: 'https://github.com/acme/website/pull/12' },
                },
            },
            checkout: { commit: '3fa9c1e5d0b7428a96c1f2e4b8d7a0c35e6f9b12', isForeign: true },
        });
        reviewed.items = {
            chat_run_of_fork_review: conversation('chat_run_of_fork_review', now - 3 * HOUR, [
                { kind: 'user', text: 'Read the changes and comment on what is wrong.' },
                { kind: 'assistant', text: 'Two findings, both in the comment.', done: true },
                {
                    kind: 'user',
                    text: '@clowdy the second one is on purpose, look at the first again',
                    from: {
                        kind: 'event',
                        by: 'octocat',
                        title: 'Fix the login on Mondays',
                        url: 'https://github.com/acme/website/pull/12',
                    },
                },
                { kind: 'assistant', text: 'Then one is left. I answered there.', done: true },
            ]),
        };
        const waiting = makeRun(task, ['succeeded', 'waiting_user'], {
            task: LANDING,
            id: 'run_waiting',
            startedAgo: 48 * MINUTE,
            state: 'waiting_user',
            wait: {
                for: 'person',
                since: now - 12 * MINUTE,
                text: question.title,
                stepId: 'build',
                chatId: 'chat_run_waiting_build',
                question,
            },
        });
        waiting.items = {
            chat_run_waiting_build: conversation('chat_run_waiting_build', now - 44 * MINUTE, [
                { kind: 'user', text: 'Build it by the plan. Commit each finished part.' },
                {
                    kind: 'assistant',
                    text: 'I moved the pages and the menu. One thing is not in the plan.',
                    done: true,
                },
                {
                    kind: 'question',
                    questionId: question.questionId,
                    title: question.title,
                    description: question.questions[0]!.prompt,
                    options: question.questions[0]!.options.map((label, index) => ({
                        id: `option_${index}`,
                        label,
                        ...(index === 0 && { recommended: true }),
                    })),
                    acceptsNote: true,
                    durable: true,
                },
            ]),
        };
        const working = makeRun(task, ['succeeded', 'succeeded', 'succeeded', 'running', 'succeeded', 'running'], {
            id: 'run_working',
            task: LANDING,
            startedAgo: 31 * MINUTE,
            logs: { tests: TEST_LOG, install: 'bun install v1.3.0\n\n 1284 packages installed [2.41s]\n' },
        });
        Object.assign(working.steps[5]!, { exitCode: 1, handedTo: 'build' });
        const repaired = makeRun(task, Array<AutomationStepState>(7).fill('succeeded'), {
            id: 'run_repaired',
            task: LANDING,
            startedAgo: 2 * DAY,
            state: 'succeeded',
            finishedAt: now - 2 * DAY + 28 * MINUTE,
            result: 'The pages moved, and the old links lead to the new ones.',
            logs: { tests: `${TEST_LOG}\n 3 failed, 212 passed\nerror: script "test" exited with code 1\n` },
        });
        Object.assign(repaired.steps[5]!, {
            exitCode: 1,
            handedTo: 'build',
            result: 'Fixed the three tests of the old links.',
        });
        makeRun(
            big,
            Array<AutomationStepState>(6)
                .fill('succeeded')
                .concat(['running', 'pending', 'pending', 'pending', 'succeeded', 'running']),
            {
                id: 'run_stopping',
                startedAgo: 2 * HOUR,
                state: 'stopping',
                cancelRequestedAt: now - 2 * MINUTE,
                cancelledBy: ANNA,
                device: {
                    machineId: machines[1]?.id ?? 'machine_linux',
                    name: machines[1]?.name ?? 'Build box',
                    online: false,
                },
                reportedAt: now - 26 * MINUTE,
                pullRequests: [{ text: 'http://git.internal/acme/blog/pulls/7', number: 7, provider: 'github' }],
            }
        );
        makeRun(release, ['succeeded', 'waiting_user'], {
            id: 'run_away',
            startedAgo: 3 * HOUR,
            state: 'waiting_user',
            trigger: { type: 'manual', at: now - 3 * HOUR, by: MAX },
            wait: {
                for: 'person',
                since: now - 2 * HOUR,
                text: 'Publish the release?',
                stepId: RELEASE.flow.flatMap(step => ('agent' in step ? [step.agent] : [])).at(-1),
                question: {
                    questionId: 'question_away',
                    title: 'Publish the release?',
                    questions: [
                        {
                            id: 'q1',
                            prompt: 'Publish the release?',
                            description: 'The notes are ready and the tests pass.',
                            options: ['Publish now', 'Wait until Monday'],
                        },
                        {
                            id: 'q2',
                            prompt: 'Who should hear about it?',
                            options: ['Everyone', 'Customers', 'Nobody'],
                            multiSelect: true,
                        },
                    ],
                },
            },
            device: {
                machineId: machines[1]?.id ?? 'machine_linux',
                name: machines[1]?.name ?? 'Build box',
                online: false,
            },
            reportedAt: now - HOUR,
        });
        makeRun(upkeep, [], {
            id: 'run_device',
            startedAgo: 9 * MINUTE,
            state: 'waiting_device',
            wait: { for: 'device', since: now - 9 * MINUTE, until: now + 51 * MINUTE, reason: 'device_offline' },
            device: {
                machineId: machines[1]?.id ?? 'machine_linux',
                name: machines[1]?.name ?? 'Build box',
                online: false,
            },
            startedAt: undefined,
            projectId: undefined,
        });
        makeRun(upkeep, [], {
            id: 'run_line',
            startedAgo: 4 * MINUTE,
            state: 'queued',
            wait: { for: 'line', since: now - 4 * MINUTE, ahead: 1 },
            startedAt: undefined,
            projectId: undefined,
        });
        makeRun(upkeep, ['succeeded'], {
            id: 'run_done',
            startedAgo: 7 * HOUR,
            state: 'succeeded',
            finishedAt: now - 7 * HOUR + 26 * MINUTE,
            result: 'Updated 14 packages. The tests pass. React stays at 19 because 20 changes how forms work.',
            pullRequests: [
                {
                    url: 'https://github.com/acme/website/pull/418',
                    number: 418,
                    repo: 'acme/website',
                    provider: 'github',
                },
            ],
        });
        makeRun(task, ['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded', 'failed'], {
            id: 'run_failed',
            task: LANDING,
            startedAgo: DAY + 2 * HOUR,
            state: 'failed',
            finishedAt: now - DAY,
            error: '3 tests failed in checkout.test.ts',
            logs: { tests: `${TEST_LOG}\n 3 failed, 212 passed\nerror: script "test" exited with code 1\n` },
        });
        makeRun(upkeep, [], {
            id: 'run_late',
            startedAgo: DAY + 7 * HOUR,
            state: 'failed',
            failure: 'device_offline',
            finishedAt: now - DAY - 6 * HOUR,
            startedAt: undefined,
            projectId: undefined,
        });
        makeRun(fromTasks, [], {
            id: 'run_chain',
            startedAgo: DAY + 3 * HOUR,
            state: 'failed',
            failure: 'chain_limit',
            error: 'The chain of runs is too long',
            finishedAt: now - DAY - 3 * HOUR,
            trigger: {
                type: 'task',
                at: now - DAY - 3 * HOUR,
                when: { status: ['In progress'], labels: ['Design'] },
                causedBy: 'run_done',
            },
            task: { id: 'task_gone', key: 'WEB-9', title: 'Move the old pages', deleted: true },
            startedAt: undefined,
            projectId: undefined,
        });
        makeRun(release, ['succeeded', 'cancelled'], {
            id: 'run_cancelled',
            startedAgo: 3 * DAY,
            state: 'cancelled',
            finishedAt: now - 3 * DAY + 11 * MINUTE,
            cancelledBy: MAX,
        });
        makeRun(upkeep, ['succeeded'], {
            id: 'run_deleted',
            startedAgo: 6 * DAY,
            state: 'succeeded',
            finishedAt: now - 6 * DAY + 14 * MINUTE,
            automation: { id: 'auto_gone', name: 'Old cleanup', version: 3, deleted: true },
            result: 'Nothing to clean up.',
        });
    }

    const listItem = ({
        document: _d,
        steps: _s,
        projectId: _p,
        items: _i,
        logs: _l,
        ...run
    }: StoredRun): AutomationRunListItem => run;
    const touch = (run: StoredRun) => {
        run.revision++;
        revision = { ...revision, runs: revision.runs + 1 };
    };
    /** The device takes an answer at once when it is there. */
    const takeAnswer = (run: StoredRun, questionId: string, by: typeof MAX | typeof ANNA, words = 'Redirect them') => {
        const given: AutomationAnswerCopy = {
            questionId,
            by: { userId: by.userId, name: by.name },
            source: 'app',
            at: Date.now(),
            state: run.device.online ? 'delivered' : 'waiting',
        };
        run.answers = [given, ...run.answers];
        if (run.device.online) {
            run.state = 'running';
            run.wait = undefined;
            for (const step of run.steps) if (step.state === 'waiting_user') step.state = 'running';
            for (const items of Object.values(run.items ?? {}))
                for (const item of items)
                    if (item.body.kind === 'question')
                        Object.assign(item.body, { answer: words, answeredBy: given.by });
        } else {
            run.state = 'waiting_device';
            run.wait = { for: 'answer', since: Date.now(), answer: given };
        }
        touch(run);
    };
    const refuse = (status: number, refusal: AutomationRefusal): BackendResponse => ({
        ok: false,
        status,
        error: refusal.error,
        ...(refusal.message && { message: refusal.message }),
        details: { ...refusal },
    });
    const dismissed = new Set<string>();
    const waitingList = (): AutomationWaitingList => {
        const items = runs
            .flatMap((run): AutomationWaitingItem[] => {
                const kind = run.state === 'failed' ? 'failed' : run.wait?.for === 'person' ? 'question' : undefined;
                if (!kind || dismissed.has(run.id)) return [];
                const since = run.wait?.since ?? run.finishedAt ?? run.createdAt;
                return [
                    {
                        kind,
                        spaceName: 'Website',
                        since,
                        run: listItem(run),
                        ...(run.id === 'run_late' && { failures: 3 }),
                    },
                ];
            })
            .sort((a, b) => a.since - b.since);
        return { items, count: items.length, revision: `${revision.runs}:${items.map(({ run }) => run.id).join()}` };
    };
    const answer = (body: unknown): BackendResponse => ({ ok: true, status: 200, body: structuredClone(body) });
    const forbidden = () =>
        refuse(403, { error: 'forbidden', message: 'Only an administrator can change automations' });
    const notFound = () => refuse(404, { error: 'not_found' });
    const notVerified = () =>
        refuse(409, { error: 'conflict', reason: 'not_verified', message: 'An administrator has to confirm it first' });

    const save = (
        stored: Stored,
        document: AutomationDocument,
        by: AutomationVersionDetail['savedBy'],
        fromVersion?: number
    ) => {
        if (JSON.stringify(stored.versions.at(-1)?.document) === JSON.stringify(document)) return;
        stored.versions.push({
            version: (stored.versions.at(-1)?.version ?? 0) + 1,
            savedAt: Date.now(),
            savedBy: by,
            document,
            ...(by.kind === 'person' && { verifiedAt: Date.now(), verifiedBy: { userId: by.userId, name: by.name } }),
            ...(fromVersion && { fromVersion }),
        });
        revision = { ...revision, automations: revision.automations + 1 };
    };
    const nameIsTaken = (name: string, except?: string) =>
        automations.some(
            item =>
                item.id !== except && item.versions.at(-1)!.document.name.toLowerCase() === name.trim().toLowerCase()
        );
    const start = (stored: Stored, { againOf, task }: { againOf?: string; task?: AutomationRunTask } = {}) => {
        const run = makeRun(stored, ['running'], {
            ...(task && { task }),
            id: `run_new_${++ids}`,
            trigger: { type: 'manual', at: Date.now(), by: MAX, ...(againOf && { againOf }) },
            createdAt: Date.now(),
            startedAt: Date.now(),
        });
        touch(run);
        return answer(listItem(run));
    };

    const device = (machineId: string, method: string, route: string, body: unknown): BackendResponse => {
        const machine = machines.find(({ id }) => id === machineId);
        if (!machine?.online) return refuse(404, { error: 'not_found', message: 'The device is offline' });
        const url = new URL(route, 'https://fixture.invalid/v1/');
        const path = url.pathname.slice('/v1/'.length);
        const log = /^automation-runs\/([^/]+)\/steps\/([^/]+)\/log$/.exec(path);
        if (log) {
            const run = runs.find(({ id }) => id === log[1]);
            const step = run?.steps.find(({ stepId }) => stepId === log[2]);
            if (!run || !step) return notFound();
            return answer({
                runId: run.id,
                stepId: step.stepId,
                kind: step.kind,
                state: step.state,
                ...(step.exitCode !== undefined && { exitCode: step.exitCode }),
                content: run.logs?.[step.stepId] ?? '',
            });
        }
        const itemsPath = /^(?:chats|runs)\/([^/]+)\/items$/.exec(path);
        if (itemsPath) {
            const chatId = decodeURIComponent(itemsPath[1]!).replace(/^turn_/, '');
            const run = runs.find(item => item.steps.some(step => step.chatId === chatId));
            const step = run?.steps.find(item => item.chatId === chatId);
            if (!run || !step) return notFound();
            run.items ??= {};
            run.items[chatId] ??= conversationOf(chatId, run, step);
            const items = run.items[chatId]!;
            const history = url.searchParams.get('history');
            if (history === 'page') return answer({ items, cursor: 'c1', eventCursor: 1 });
            if (history === 'changes')
                return answer({ changes: items.map(item => ({ item })), cursor: 'c1', eventCursor: 1, more: false });
            return answer(items);
        }
        if (method === 'POST' && path === 'commands') {
            const command = body as {
                type: string;
                requestId: string;
                runId?: string;
                chatId?: string;
                text?: string;
                answer?: string;
            };
            const chatId = command.chatId ?? command.runId?.replace(/^turn_/, '') ?? '';
            const run = runs.find(item => item.steps.some(step => step.chatId === chatId));
            if (!run)
                return answer({
                    ok: false,
                    requestId: command.requestId,
                    error: { code: 'not_found', message: 'Not found' },
                });
            const items = (run.items ??= {})[chatId] ?? [];
            if (command.type === 'run.answer' || command.type === 'run.answerWithNote') {
                run.items[chatId] = items.map(item =>
                    item.body.kind === 'question'
                        ? {
                              ...item,
                              body: {
                                  ...item.body,
                                  answer: command.answer ?? '',
                                  answeredBy: { userId: 'user_max', name: 'Max' },
                              },
                          }
                        : item
                );
                run.state = 'running';
                run.wait = undefined;
                for (const step of run.steps) if (step.state === 'waiting_user') step.state = 'running';
                touch(run);
            } else if (command.type === 'chat.send') {
                run.items[chatId] = [
                    ...items,
                    itemAt(chatId, items.length, Date.now(), {
                        kind: 'user',
                        text: command.text ?? '',
                        author: { userId: 'user_max', name: 'Max' },
                    }),
                ];
            }
            return answer({ ok: true, requestId: command.requestId });
        }
        return notFound();
    };

    return async ({
        method,
        path,
        body,
    }: Pick<BackendRequest, 'method' | 'path' | 'body'>): Promise<BackendResponse | undefined> => {
        const url = new URL(path, 'https://fixture.invalid');
        const daemon = new RegExp(`^/v1/machines/([^/]+)/spaces/${spaceId}/automations/daemon/v1/(.*)$`).exec(
            url.pathname
        );
        if (daemon) return device(decodeURIComponent(daemon[1]!), method, `${daemon[2]}${url.search}`, body);

        const waiting = /^\/v1\/automations\/waiting(?:\/(.*))?$/.exec(url.pathname);
        if (waiting) {
            if (mode === 'loading') return new Promise(() => {});
            if (mode === 'offline') return { ok: false, status: 0, error: 'unreachable' };
            const [runId, action] = (waiting[1] ?? '').split('/');
            if (action === 'dismiss') {
                dismissed.add(decodeURIComponent(runId!));
                touch(runs[0]!);
            }
            const list = waitingList();
            return answer(waiting[1] ? { revision: list.revision, count: list.count } : list);
        }
        const own = new RegExp(`^/v1/spaces/${spaceId}/(automations|automation-runs)(?:/(.*))?$`).exec(url.pathname);
        if (!own) return undefined;
        if (mode === 'loading') return new Promise(() => {});
        if (mode === 'offline') return { ok: false, status: 0, error: 'unreachable' };
        if (mode === 'no-access') return notFound();

        const parts = (own[2] ?? '').split('/').filter(Boolean).map(decodeURIComponent);
        const input = (body ?? {}) as Record<string, unknown>;

        if (own[1] === 'automation-runs') {
            if (parts.length === 0) {
                const filter = url.searchParams.get('filter');
                const automation = url.searchParams.get('automation');
                const task = url.searchParams.get('task');
                const limit = Number(url.searchParams.get('limit') ?? 50);
                const from = Number(url.searchParams.get('cursor') ?? 0);
                const found = runs
                    .filter(run => !automation || run.automation.id === automation)
                    .filter(run => !task || run.task?.id === task)
                    .filter(run =>
                        filter === 'active'
                            ? !isTerminalAutomationRunState(run.state)
                            : filter === 'waiting'
                              ? run.state === 'waiting_user'
                              : filter === 'finished'
                                ? isTerminalAutomationRunState(run.state)
                                : filter === 'failed'
                                  ? run.state === 'failed'
                                  : true
                    )
                    .sort((a, b) => b.createdAt - a.createdAt);
                return answer({
                    runs: found.slice(from, from + limit).map(listItem),
                    nextCursor: from + limit < found.length ? String(from + limit) : null,
                });
            }
            const run = runs.find(({ id }) => id === parts[0]);
            if (!run) return notFound();
            if (!parts[1]) {
                const { items: _i, logs: _l, ...detail } = run;
                return answer(detail);
            }
            if (parts[1] === 'answer') {
                const given = input as unknown as AutomationAnswer;
                // In the conflict mode Anna answers a moment before the person does.
                if (mode === 'conflict' && !run.answers.some(({ questionId }) => questionId === given.questionId))
                    takeAnswer(run, given.questionId, ANNA);
                const first = run.answers.find(({ questionId }) => questionId === given.questionId);
                if (first) return refuse(409, { error: 'conflict', reason: 'answered', answer: first });
                if (run.wait?.for !== 'person' || run.wait.question?.questionId !== given.questionId)
                    return refuse(409, { error: 'conflict', reason: 'question_closed' });
                takeAnswer(run, given.questionId, MAX, Object.values(given.answers).join(', '));
                return answer(listItem(run));
            }
            if (parts[1] === 'cancel') {
                if (isTerminalAutomationRunState(run.state))
                    return refuse(409, { error: 'conflict', reason: 'run_state', message: 'The run has ended' });
                if (run.startedAt === undefined)
                    Object.assign(run, { state: 'cancelled', finishedAt: Date.now(), wait: undefined });
                else if (run.cancelRequestedAt === undefined)
                    Object.assign(run, { state: 'stopping', cancelRequestedAt: Date.now() });
                else if (Date.now() - run.cancelRequestedAt > AUTOMATION_CLOSE_AFTER_MS)
                    Object.assign(run, { state: 'cancelled', note: 'may_still_run', finishedAt: Date.now() });
                run.cancelledBy ??= MAX;
                touch(run);
                return answer(listItem(run));
            }
            const stored = automations.find(({ id }) => id === run.automation.id);
            if (!stored || verifiedOf(stored)?.version !== stored.versions.at(-1)!.version) return notVerified();
            if (parts[1] === 'again') return start(stored, { againOf: run.id, task: run.task });
            if (run.state !== 'failed')
                return refuse(409, {
                    error: 'conflict',
                    reason: 'run_state',
                    message: 'Only a failed run can be retried',
                });
            if (!run.device.online)
                return refuse(409, { error: 'conflict', reason: 'device_offline', message: 'The device is offline' });
            Object.assign(run, { state: 'running', error: undefined, failure: undefined, finishedAt: undefined });
            for (const step of run.steps) if (step.state === 'failed') step.state = 'running';
            touch(run);
            return answer(listItem(run));
        }

        if (parts[0] === 'revision')
            return answer({
                ...revision,
                waitingRuns: runs.filter(run => run.state === 'waiting_user').length,
                notVerified: automations.filter(item => verifiedOf(item)?.version !== item.versions.at(-1)!.version)
                    .length,
                now: Date.now(),
            } satisfies AutomationsRevision);
        if (parts[0] === 'check') {
            if (!isAdmin) return forbidden();
            const document = input.document as AutomationDocument;
            const problems = problemsOf(document);
            const current = automations.find(({ id }) => id === input.automation)?.versions.at(-1)?.document;
            return answer({
                ok: problems.length === 0,
                problems,
                warnings: warningsOf(document),
                changes: changesBetween(current, document),
            });
        }
        if (parts.length === 0) {
            if (method === 'GET')
                return answer({ automations: automations.map(itemOf).sort((a, b) => a.name.localeCompare(b.name)) });
            if (!isAdmin) return forbidden();
            const document = input.document as AutomationDocument;
            const problems = problemsOf(document);
            if (problems.length > 0)
                return refuse(400, {
                    error: 'invalid',
                    reason: 'document_invalid',
                    message: 'The document has errors',
                    problems,
                });
            if (nameIsTaken(document.name))
                return refuse(409, {
                    error: 'conflict',
                    reason: 'name_taken',
                    message: 'Another automation has this name',
                });
            const stored: Stored = { id: `auto_new_${++ids}`, enabled: false, createdAt: Date.now(), versions: [] };
            automations.push(stored);
            save(stored, document, MAX);
            return answer(detailOf(stored));
        }

        const stored = automations.find(({ id }) => id === parts[0]);
        if (!stored) return notFound();
        const newest = stored.versions.at(-1)!;
        if (parts[1] === 'runs') {
            if (verifiedOf(stored)?.version !== newest.version) return notVerified();
            if (input.task === undefined && newest.document.triggers.every(({ type }) => type === 'task'))
                return refuse(409, { error: 'conflict', reason: 'task_needed', message: 'Name a task' });
            return start(stored, {
                ...(input.task !== undefined && { task: { ...LANDING, id: String(input.task) } }),
            });
        }
        if (method === 'GET') {
            if (!parts[1]) return answer(detailOf(stored));
            if (parts[1] === 'changes') {
                const at = (name: string) =>
                    stored.versions.find(({ version }) => version === Number(url.searchParams.get(name)))?.document;
                return answer({ changes: changesBetween(at('from'), at('to') ?? newest.document) });
            }
            if (parts[1] === 'versions' && parts[2])
                return answer(stored.versions.find(({ version }) => version === Number(parts[2])));
            return answer({ versions: detailOf(stored).versions, nextBefore: null });
        }
        if (!isAdmin) return forbidden();
        if (method === 'DELETE') {
            automations.splice(automations.indexOf(stored), 1);
            for (const run of runs) if (run.automation.id === stored.id) run.automation.deleted = true;
            revision = { automations: revision.automations + 1, runs: revision.runs + 1 };
            return answer({ automationId: stored.id });
        }
        if (parts[1] === 'verify') {
            if (input.version !== newest.version)
                return refuse(409, { error: 'conflict', reason: 'newer_version', currentVersion: newest.version });
            Object.assign(newest, { verifiedAt: Date.now(), verifiedBy: { userId: 'user_max', name: 'Max' } });
            revision = { ...revision, automations: revision.automations + 1 };
            return answer(detailOf(stored));
        }
        if (parts[1] === 'enabled') {
            if (input.enabled && verifiedOf(stored)?.version !== newest.version) return notVerified();
            if (input.enabled && !placeOf(newest.document))
                return refuse(409, { error: 'conflict', reason: 'place_missing', message: 'The device is gone' });
            stored.enabled = input.enabled === true;
            revision = { ...revision, automations: revision.automations + 1 };
            return answer(detailOf(stored));
        }
        // A save. In the conflict mode Anna saves a moment before each of the person's first saves.
        if (mode === 'conflict' && newest.savedBy.name !== 'Anna')
            save(
                stored,
                { ...newest.document, description: 'Anna made this clearer', limits: { run_minutes: 120 } },
                ANNA
            );
        const current = stored.versions.at(-1)!;
        if (input.baseVersion !== current.version)
            return refuse(409, {
                error: 'conflict',
                reason: 'newer_version',
                message: 'Somebody saved a newer version',
                currentVersion: current.version,
            });
        const document =
            typeof input.fromVersion === 'number'
                ? stored.versions.find(({ version }) => version === input.fromVersion)!.document
                : (input.document as AutomationDocument);
        const problems = problemsOf(document);
        if (problems.length > 0)
            return refuse(400, {
                error: 'invalid',
                reason: 'document_invalid',
                message: 'The document has errors',
                problems,
            });
        if (nameIsTaken(document.name, stored.id))
            return refuse(409, {
                error: 'conflict',
                reason: 'name_taken',
                message: 'Another automation has this name',
            });
        save(
            stored,
            document,
            // Only the fixtures read `byAgent`: a screenshot saves as an agent would while the page is open.
            input.byAgent ? { kind: 'agent', userId: 'user_max', name: 'Max' } : MAX,
            typeof input.fromVersion === 'number' ? input.fromVersion : undefined
        );
        return answer(detailOf(stored));
    };
}

const TEST_LOG = [
    '$ bun run test',
    '',
    ...Array.from(
        { length: 24 },
        (_, index) => ` ✓ src/pages/page-${index + 1}.test.ts (${3 + (index % 7)} tests) ${40 + index * 3}ms`
    ),
    '',
].join('\n');

const itemAt = (chatId: string, seq: number, at: number, body: StreamItemBody): StreamItem => ({
    id: `item_${chatId}_${seq}`,
    runId: `turn_${chatId}`,
    seq,
    at,
    body,
});

const conversation = (chatId: string, from: number, bodies: StreamItemBody[]): StreamItem[] =>
    bodies.map((body, index) => itemAt(chatId, index, from + index * MINUTE, body));

function conversationOf(
    chatId: string,
    run: AutomationRunDetail,
    { stepId, state }: AutomationRunStepCopy
): StreamItem[] {
    const step = flattenAutomationSteps(run.document.flow).find(({ id }) => id === stepId)?.step;
    const text = step && isAgentStep(step) ? step.do : step && isScriptStep(step) ? step.run : '';
    const isOver = state === 'succeeded' || state === 'failed' || state === 'cancelled';
    return conversation(chatId, run.createdAt, [
        { kind: 'user', text },
        { kind: 'assistant', text: 'I will look at the code first.', done: true },
        {
            kind: 'tool',
            toolCallId: 'tool_1',
            name: 'Bash',
            input: { command: 'rg --files src/pages' },
            state: isOver ? 'done' : 'running',
            ...(isOver && { output: 'src/pages/index.tsx\nsrc/pages/blog.tsx' }),
        },
        ...(isOver
            ? [
                  {
                      kind: 'tool' as const,
                      toolCallId: 'tool_2',
                      name: 'Read',
                      input: { file_path: '/tmp/page.png' },
                      state: 'done' as const,
                      images: [{ id: `${FIXTURE_SHOT_PREFIX}-run`, mimeType: 'image/png' as const }],
                  },
              ]
            : []),
        ...(isOver ? [{ kind: 'assistant' as const, text: 'Done. Each part is in its own commit.', done: true }] : []),
    ]);
}
