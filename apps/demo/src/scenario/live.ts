/**
 * What moves in the demo, as a backend with agents behind it would: the first chat finishes its work while another agent works beside it, a pull request
 * passes and is merged, a release is published, a load test ends, and an answer has a continuation. The first minutes have something new every few seconds.
 */

import { seconds } from '../runtime/clock';
import launchResult from './answers/launch-result.md?raw';
import { bash, ciJobs, edit, NOW, tool, user } from './build';
import { SERVER } from './cloud';
import { CHART_COLORS, CHART_COLORS_TEST, DARK_TOKENS, ORBIT_FILES } from './code';
import { DARK_CHAT, DARK_PLACE, LAUNCH_CHAT, ORBIT, ORBIT_PLACE, SERVER_CHAT, SSO_CI, SSO_PR } from './orbit';
import { RELEASE_CHAT, RELEASE_CI } from './spaces';
import { follow, report, Turn } from './turn';
import { answerVisitors } from './visitor';

import type { ChatCiRun, CiRun } from '@clowdy/protocol';
import type { Demo } from '../runtime/boot';
import type { DemoTransport } from '../runtime/DemoTransport';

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

const TOKENS = 'styles/tokens.css';
const PRICING = `import { plans } from '../../server/billing/plans';

export function Pricing() {
    return (
        <main className="pricing">
            {plans.map(plan => (
                <PlanCard key={plan.id} plan={plan} />
            ))}
        </main>
    );
}
`;

/** Another agent, in a worktree of its own: its changes grow in the list of chats, and end in a commit. */
async function dark(transport: DemoTransport): Promise<void> {
    const runId = `run-${DARK_CHAT}`;
    const turn = new Turn(transport, runId);
    const reading = transport.device.data.items[runId]?.find(
        ({ body }) => body.kind === 'tool' && body.toolCallId === 'dark-read'
    );

    await seconds(3);
    if (reading?.body.kind === 'tool' && turn.isOn)
        transport.writeItem(runId, {
            id: reading.id,
            body: { ...reading.body, state: 'done', output: ORBIT_FILES[TOKENS]! },
        });

    await turn.change(
        DARK_PLACE,
        TOKENS,
        ORBIT_FILES[TOKENS]! + DARK_TOKENS,
        5,
        edit(TOKENS, '    --radius: 12px;\n}', `    --radius: 12px;\n}\n${DARK_TOKENS.trimEnd()}`)
    );
    turn.progress(2);
    await turn.say(
        'The page is dark now. The charts keep their light colors, because a canvas does not know about CSS.'
    );
    await turn.change(DARK_PLACE, 'src/charts/colors.ts', CHART_COLORS, 6);
    await turn.change(DARK_PLACE, 'src/charts/colors.test.ts', CHART_COLORS_TEST, 4);
    turn.progress(3);
    await turn.call(bash('bun run test charts', 'Run the tests of the charts', '7 passed (0.44s)'), 5);
    if (!turn.isOn) return;

    const made = transport.commit(
        ORBIT,
        DARK_PLACE,
        [TOKENS, 'src/charts/colors.ts', 'src/charts/colors.test.ts'],
        'feat(charts): follow the dark theme of the system'
    );

    if (made)
        await turn.call(
            bash(
                'git commit -m "feat(charts): follow the dark theme of the system"',
                'Commit the change',
                `[dark-charts ${made.shortSha}] ${made.files} file${made.files === 1 ? '' : 's'} changed`
            ),
            1.5
        );

    turn.progress(4);
    await turn.say(
        made
            ? 'The dashboard and its charts follow the system now, and switch without a reload. It is one commit on `dark-charts`, ready for a pull request.'
            : 'The dashboard and its charts are done. You took care of the files before I could commit them, so there is nothing left for me to do here.'
    );
    turn.end();
}

/** A job that took this many seconds, however long the visitor was away meanwhile. */
const pass = (startedAt: number, name: string, seconds: number, work: string) =>
    ciJobs(startedAt, [{ name, state: 'passed', seconds, work }])[0]!;

/** What woke the agent of a chat, and what it says to that. A chat that is busy with the visitor is left alone. */
async function wake(
    transport: DemoTransport,
    chatId: string,
    { title, url }: Pick<CiRun, 'title' | 'url'>,
    text: string,
    merged?: true
): Promise<void> {
    const runId = transport.beginTurn(
        chatId,
        user('', { from: { kind: 'ci', title, url, state: 'passed', ...(merged && { merged }) } })
    );
    if (runId === undefined) return;

    const turn = new Turn(transport, runId);

    await seconds(2);
    await turn.say(text);
    turn.end();
}

/** The pull request gets its checks and a review, is merged, and goes live. */
async function checks(transport: DemoTransport): Promise<void> {
    const done = SSO_CI.jobs.slice(0, 3);
    const e2eAt = SSO_CI.jobs.find(({ name }) => name === 'e2e-tests')?.startedAt ?? NOW;

    await seconds(34);

    const tested = pass(e2eAt, 'e2e-tests', 130, 'Run the browser tests');
    const previewAt = Date.now();

    transport.updateChecks(
        ORBIT,
        SSO_PR.url,
        { ...SSO_CI, jobs: [...done, tested, ...ciJobs(previewAt, [{ name: 'preview', state: 'running' }])] },
        { state: 'pending', passing: 4, failing: 0, pending: 1, skipped: 0 }
    );
    await seconds(16);
    transport.updateChecks(
        ORBIT,
        SSO_PR.url,
        {
            ...SSO_CI,
            state: 'passed',
            finishedAt: Date.now(),
            jobs: [...done, tested, pass(previewAt, 'preview', 16, 'Deploy the preview')],
        },
        { state: 'passing', passing: 5, failing: 0, pending: 0, skipped: 0 }
    );
    await wake(
        transport,
        'cht_sso',
        SSO_CI,
        'All five checks pass, and the preview is up. It waits for a review now, and I go on when it is merged.'
    );

    await seconds(14);
    transport.updatePullRequest(ORBIT, SSO_PR.url, {
        state: 'merged',
        reviewDecision: 'approved',
        mergeability: undefined,
        updatedAt: Date.now(),
    });

    const deployAt = Date.now();
    const deploy = (change: Partial<ChatCiRun>) =>
        transport.updateCi('ci_sso', ({ finishedAt: _finishedAt, ...known }) => ({
            ...known,
            afterMerge: true,
            mergedInto: 'main',
            startedAt: deployAt,
            ...change,
        }));

    deploy({ state: 'running', jobs: ciJobs(deployAt, [{ name: 'deploy', state: 'running' }]) });
    await seconds(20);
    deploy({
        state: 'passed',
        finishedAt: Date.now(),
        jobs: [pass(deployAt, 'deploy', 20, 'Deploy to production')],
    });
    await wake(
        transport,
        'cht_sso',
        SSO_CI,
        'Mia approved it, it is merged, and it is live. Workspaces on the Scale plan see **Continue with SSO** on the sign-in page.',
        true
    );
}

/** The release in another Space is published meanwhile. */
async function release(transport: DemoTransport): Promise<void> {
    const change = (name: string, jobs: ChatCiRun['jobs'], rest: Partial<ChatCiRun> = {}) =>
        transport.updateCi(RELEASE_CI, run => ({
            ...run,
            ...rest,
            jobs: [...run.jobs.filter(job => job.name !== name && job.name !== 'publish'), ...jobs],
        }));
    const run = transport.device.ci.find(({ id }) => id === RELEASE_CI);
    if (!run) return;

    const macosAt = run.jobs.find(({ name }) => name === 'macos')?.startedAt ?? NOW;

    await seconds(18);

    const publishAt = Date.now();
    const macos = pass(macosAt, 'macos', 344, 'Sign and notarize');

    change('macos', [macos, ...ciJobs(publishAt, [{ name: 'publish', state: 'running' }])]);
    await seconds(9);
    change('macos', [macos, pass(publishAt, 'publish', 9, 'Publish the release')], {
        state: 'passed',
        finishedAt: Date.now(),
    });
    await wake(
        transport,
        RELEASE_CHAT,
        run,
        'Tidepool 2.0.0 is published for macOS, Windows and Linux. The notes are on the release page.'
    );
}

const LOAD_TEST = 'bg-k6';

/** The commands in the background of the build server end. */
async function load(transport: DemoTransport): Promise<void> {
    const runId = `run-${SERVER_CHAT}`;

    await seconds(95);

    // The visitor may be talking to the agent just now, or has stopped the test.
    for (let run = transport.run(runId); run?.status !== 'waiting_background'; run = transport.run(runId)) {
        if (!run?.background?.length) return;
        await seconds(3);
    }

    if (!transport.run(runId)?.background?.some(({ id }) => id === LOAD_TEST)) return;

    transport.updateRun(runId, { status: 'running', statusReason: undefined, background: undefined });

    const turn = new Turn(transport, runId);

    await turn.call(
        bash(
            'tail -n 4 load/overnight.log',
            'Read the result',
            'requests: 4,512,907\nfailed: 0\np95: 84 ms\nmemory: 312 MB'
        ),
        2
    );
    await turn.say(
        'The load test is over: **4.5 million requests**, none failed, and 95% were answered within 84 ms. The memory went from 310 to 312 MB, so nothing leaks.'
    );
    turn.end();
}

/** How the chats that wait for the person go on. */
function continuations(): Record<string, (turn: Turn, decision?: string) => Promise<void>> {
    return {
        'run-cht_pricing': async turn => {
            await turn.change(ORBIT_PLACE, 'src/pricing/Pricing.tsx', PRICING, 2);
            await turn.call(
                tool('Bash', { command: 'bun run typecheck', description: 'Check the types' }, { output: '' }),
                1.5
            );
            await turn.say(
                'The page is at `/pricing`, with the prices from `server/billing/plans.ts`. It works on a phone as well.'
            );
        },
        'run-cht_import': async turn => {
            await turn.change(
                ORBIT_PLACE,
                '.briefback/import/plan.md',
                '# CSV import\n\n- [ ] Read the file in a job\n- [ ] Match the columns\n- [ ] List the rows that were skipped\n',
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

        const story = async () => {
            // The fixture thanks for an answer itself.
            await seconds(isAnswer ? 2 : 0.4);
            await script(turn, command.type === 'run.decide' ? command.decision : undefined);
            turn.end();
        };

        follow(story(), () => turn.end());
    };
}

export function playDemo({ computer, devices }: Demo): void {
    const server = devices[SERVER];

    const ending = (transport: DemoTransport, chatId: string) => () => {
        const runId = `run-${chatId}`;

        if (transport.run(runId)?.status === 'running') transport.endTurn(runId);
    };

    follow(launch(computer), ending(computer, LAUNCH_CHAT));
    follow(dark(computer), ending(computer, DARK_CHAT));
    follow(checks(computer));
    follow(release(computer));
    if (server) follow(load(server), ending(server, SERVER_CHAT));

    for (const transport of [computer, ...Object.values(devices)]) {
        goOn(transport);
        answerVisitors(transport);
    }
}
