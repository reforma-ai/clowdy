/** What moves in the demo: the first chat finishes its work, a pull request gets its checks, and an answer has a continuation. */

import launchResult from './answers/launch-result.md?raw';
import { ciJobs, NOW, says, tool, write } from './build';
import { LAUNCH_CHAT, ORBIT, SSO_CI, SSO_PR } from './orbit';

import type { RunStatus, StreamItemBody } from '@clowdy/protocol';
import type { Demo } from '../runtime/boot';
import type { DemoTransport } from '../runtime/DemoTransport';

const seconds = (count: number) => new Promise<void>(resolve => setTimeout(resolve, count * 1000));

let writtenItems = 0;

/** Writes the turn of one chat. Every step waits, and nothing more is written once the run has stopped, also when a new message starts it again. */
class Turn {
    isOn = true;

    constructor(
        private readonly transport: DemoTransport,
        private readonly runId: string
    ) {
        // Only what happens from now on.
        const leave = transport.subscribe(
            Number.POSITIVE_INFINITY,
            ({ data }) => {
                if (data.type !== 'run.upserted' || data.run.id !== runId || data.run.status === 'running') return;

                this.isOn = false;
                leave();
            },
            () => undefined
        );
    }

    #write(body: StreamItemBody, id = `live-${++writtenItems}`): string {
        if (this.isOn) this.transport.writeItem(this.runId, { id, body });

        return id;
    }

    /** A tool call that takes this long. */
    async call(body: Extract<StreamItemBody, { kind: 'tool' }>, length: number): Promise<void> {
        const { output, images, ...rest } = body;
        const id = this.#write({ ...rest, state: 'running' });

        await seconds(length);
        this.#write(body, id);
        await seconds(0.4);
    }

    /** An answer, as the agent writes it. */
    async say(text: string): Promise<void> {
        const words = text.split(/(?<=\s)/);
        let id: string | undefined;

        for (let end = 6; end < words.length && this.isOn; end += 6) {
            id = this.#write({ kind: 'assistant', text: words.slice(0, end).join(''), done: false }, id);
            await seconds(0.12);
        }

        this.#write(says(text), id);
    }

    /** Moves the work progress on to this step. */
    progress(current: number): void {
        const plan = this.transport.run(this.runId)?.workPlan;
        if (!plan || !this.isOn) return;

        this.transport.updateRun(this.runId, {
            workPlan: {
                ...plan,
                steps: plan.steps.map((step, index) => ({
                    ...step,
                    status: index < current ? 'completed' : index === current ? 'in_progress' : 'pending',
                })),
            },
        });
    }

    end(): void {
        if (this.isOn) this.transport.endTurn(this.runId);
    }
}

/** Ends a sub-agent with its report, unless the person has stopped it. */
function report(transport: DemoTransport, id: string, call: string, result: string): void {
    const run = transport.run(id);
    if (run?.status !== 'running') return;

    for (const { id: itemId, body } of [...(transport.device.data.items[id] ?? [])])
        if (body.kind === 'tool' && body.state === 'running')
            transport.writeItem(id, { id: itemId, body: { ...body, state: 'done' } });

    transport.writeItem(id, { id: `${id}-report`, body: says(result) });
    transport.updateRun(id, { status: 'succeeded' as RunStatus, result, finishedAt: Date.now() });

    const parent = transport.device.data.items[run.parentRunId!]?.find(
        ({ body }) => body.kind === 'tool' && body.toolCallId === call
    );
    if (parent?.body.kind === 'tool')
        transport.writeItem(run.parentRunId!, {
            id: parent.id,
            body: { ...parent.body, state: 'done', output: result },
        });
}

async function launch(transport: DemoTransport): Promise<void> {
    const runId = `run-${LAUNCH_CHAT}`;
    const turn = new Turn(transport, runId);
    const tests = transport.device.data.items[runId]?.find(
        ({ body }) => body.kind === 'tool' && body.toolCallId === 'launch-tests'
    );

    await seconds(7);
    report(
        transport,
        'run_review',
        'agent-review',
        'No wrong numbers. One fix: a chart with no data now says so instead of staying empty.'
    );
    await seconds(4);
    report(transport, 'run_tests', 'agent-tests', 'Nine tests for the tiles and the period switch, all passing.');
    await seconds(2);

    if (tests?.body.kind === 'tool' && turn.isOn)
        transport.writeItem(runId, {
            id: tests.id,
            body: { ...tests.body, state: 'done', output: '48 passed (3.12s)' },
        });

    turn.progress(3);
    await turn.say('All 48 tests pass, with the nine new ones. Now a look at the page itself.');
    await seconds(0.8);
    await turn.call(
        tool(
            'browser',
            {
                title: 'Open the new dashboard',
                code: "await tab.goto('http://localhost:5173/')",
                url: 'http://localhost:5173/',
                pageTitle: 'Dashboard | Orbit',
                operations: ['navigate', 'read'],
            },
            { images: [{ id: 'demo-shot-dashboard', mimeType: 'image/png' }] }
        ),
        4
    );
    await turn.call(
        tool('browser', {
            title: 'Switch to the month',
            code: "await tab.click('text=month')",
            operations: ['click', 'read'],
        }),
        2.5
    );
    turn.progress(4);
    await seconds(1.5);
    await turn.say(launchResult);
    turn.progress(5);
    turn.end();
}

async function checks(transport: DemoTransport): Promise<void> {
    const job = (name: string) => SSO_CI.jobs.find(candidate => candidate.name === name)!;
    const passed = (name: string, startedAt: number, work: string) =>
        ciJobs(startedAt, [{ name, state: 'passed', seconds: Math.round((Date.now() - startedAt) / 1000), work }])[0]!;
    const done = SSO_CI.jobs.slice(0, 3);

    await seconds(34);

    const tested = passed('e2e-tests', job('e2e-tests').startedAt ?? NOW, 'Run the browser tests');
    const previewAt = Date.now();

    transport.updateChecks(
        ORBIT,
        SSO_PR.url,
        { ...SSO_CI, jobs: [...done, tested, ...ciJobs(previewAt, [{ name: 'preview', state: 'running' }])] },
        { state: 'pending', passing: 4, failing: 0, pending: 1, skipped: 0 }
    );
    await seconds(22);
    transport.updateChecks(
        ORBIT,
        SSO_PR.url,
        {
            ...SSO_CI,
            state: 'passed',
            finishedAt: Date.now(),
            jobs: [...done, tested, passed('preview', previewAt, 'Deploy the preview')],
        },
        { state: 'passing', passing: 5, failing: 0, pending: 0, skipped: 0 }
    );
}

/** How the chats that wait for the person go on. */
function continuations(): Record<string, (turn: Turn, decision?: string) => Promise<void>> {
    return {
        'run-cht_pricing': async turn => {
            await turn.call(write('src/pricing/Pricing.tsx', 'export function Pricing() {\n    // ...\n}'), 2);
            await turn.call(
                tool('Bash', { command: 'bun run typecheck', description: 'Check the types' }, { output: '' }),
                1.5
            );
            await turn.say(
                'The page is at `/pricing`, with the prices from `server/billing/plans.ts`. It works on a phone as well.'
            );
        },
        'run-cht_import': async turn => {
            await turn.call(
                write(
                    '.briefback/import/plan.md',
                    '# CSV import\n\n- [ ] Read the file in a job\n- [ ] Match the columns\n- [ ] List the rows that were skipped'
                ),
                2
            );
            await turn.say(
                'The plan has three stages: read the file in a job, match the columns, and list the rows that were skipped. Say the word and I start with the first one.'
            );
        },
        'run-cht_postgres': async (turn, decision) => {
            if (decision === 'reject') {
                await turn.say(
                    'Staging stays as it is. The backup is in `/backup/staging.sql` if you want to do it later.'
                );

                return;
            }

            await turn.call(
                tool(
                    'Bash',
                    {
                        command: 'sudo systemctl stop postgresql && pg_upgrade --link --jobs 4',
                        description: 'Stop staging and upgrade the database',
                    },
                    { output: 'Upgrade Complete' }
                ),
                4
            );
            await turn.call(
                tool(
                    'Bash',
                    { command: 'psql -c "select version()"', description: 'Check the version' },
                    { output: 'PostgreSQL 18.1' }
                ),
                1
            );
            await turn.say(
                'Staging runs on **Postgres 18.1**. It was down for 41 seconds, and every table has the same number of rows as before.'
            );
        },
    };
}

function goOn(transport: DemoTransport): void {
    const scripts = continuations();

    transport.onCommand = command => {
        const isAnswer = command.type === 'run.answer' || command.type === 'run.answerWithNote';
        if (!isAnswer && command.type !== 'run.decide') return;

        const script = scripts[command.runId];
        if (!script || transport.run(command.runId)?.status !== 'running') return;

        const turn = new Turn(transport, command.runId);

        // The fixture thanks for an answer itself.
        void seconds(isAnswer ? 2 : 0.4)
            .then(() => script(turn, command.type === 'run.decide' ? command.decision : undefined))
            .then(() => turn.end());
    };
}

export function playDemo({ computer, devices }: Demo): void {
    void launch(computer);
    void checks(computer);
    for (const transport of [computer, ...Object.values(devices)]) goOn(transport);
}
