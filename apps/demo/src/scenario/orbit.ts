/** Orbit, the Space that opens first: an analytics app with work on three devices. */

import { headOf } from '../runtime/checkout';
import estimate from './answers/estimate.md?raw';
import launchPlan from './answers/launch-plan.md?raw';
import { CARDS, SLIDER, TABLE } from './answers/previews';
import revenue from './answers/revenue.md?raw';
import {
    agent,
    ago,
    bash,
    ciJobs,
    commit,
    type DeviceBuilder,
    edit,
    grep,
    MINUTE,
    NOW,
    prepared,
    read,
    says,
    spawn,
    thinks,
    tool,
    user,
    worktree,
    write,
} from './build';
import {
    CACHE_FILES,
    DASHBOARD_FILES,
    FORMAT_AFTER,
    ORBIT_FILES,
    SSO_LOGIN,
    SSO_SERVER,
    SSO_TESTS,
    TIMEZONE_FILES,
    VIEWS_FIRST,
    VIEWS_SECOND,
    VIEWS_UNCOMMITTED,
} from './code';
import { ORBIT_ICON } from './icons';

import type { CiRun, GitPullRequest } from '@clowdy/protocol';
import type { DemoCheckout } from '../runtime/checkout';

export const ORBIT = 'prj_orbit';
export const ORBIT_SERVER = 'prj_orbit_server';
export const ORBIT_MINI = 'prj_orbit_mini';
export const LAUNCH_CHAT = 'cht_launch';

const REMOTE = 'git@github.com:northwind/orbit.git';
const PULLS = 'https://github.com/northwind/orbit/pull';
const FOLDER = 'fld_orbit';
const PATH = '/Users/alex/code/orbit';
const TREES = '/Users/alex/.clowdy/worktrees/orbit';

const MERGE = commit(52, 'fix(reports): start the day in the workspace time zone', TIMEZONE_FILES);

const HISTORY = [
    MERGE,
    commit(60 * 5, 'feat(reports): export a report as a file', [], 'mia'),
    commit(60 * 22, 'chore: update dependencies', [], 'sam'),
    commit(60 * 27, 'feat(alerts): send an alert to a channel', [], 'alex'),
    commit(60 * 49, 'perf(events): write visits in batches', [], 'mia'),
    commit(60 * 72, 'Release 3.2.0', [], 'sam'),
];
/** Where the open branches started. */
const BEFORE_MERGE = HISTORY.slice(1);

const pull = (number: number, title: string, head: string, rest: Partial<GitPullRequest>): GitPullRequest => ({
    number,
    title,
    url: `${PULLS}/${number}`,
    state: 'open',
    base: 'main',
    head,
    headCommit: '',
    updatedAt: ago(4),
    checks: { state: 'passing', passing: 6, failing: 0, pending: 0, skipped: 0 },
    ...rest,
});

/* The worktrees on this computer */

const views: DemoCheckout = {
    branch: 'saved-views',
    commits: [
        commit(24, 'feat(views): pick a saved view in reports', VIEWS_SECOND),
        commit(38, 'feat(views): keep the filters and the order of a report', VIEWS_FIRST),
    ],
    history: HISTORY,
    uncommitted: VIEWS_UNCOMMITTED,
};

const sso: DemoCheckout = {
    branch: 'sso',
    commits: [
        commit(6, 'test(auth): cover a callback of another session', SSO_TESTS),
        commit(17, 'feat(auth): continue with SSO on the sign-in page', SSO_LOGIN),
        commit(29, 'feat(auth): sign in through an identity provider', SSO_SERVER),
    ],
    history: BEFORE_MERGE,
    uncommitted: [],
    behind: 1,
    unpushed: 0,
};

export const SSO_PR = pull(218, 'feat(auth): sign in with SSO', 'sso', {
    headCommit: headOf(sso),
    reviewDecision: 'review_required',
    mergeability: 'blocked',
    checks: { state: 'pending', passing: 3, failing: 0, pending: 2, skipped: 0 },
});
const ssoStart = NOW - 96_000;
export const SSO_CI: CiRun = {
    url: SSO_PR.url,
    title: `#218 ${SSO_PR.title}`,
    state: 'running',
    startedAt: ssoStart,
    jobs: ciJobs(ssoStart, [
        { name: 'lint', state: 'passed', seconds: 31 },
        { name: 'typecheck', state: 'passed', seconds: 48 },
        { name: 'unit-tests', state: 'passed', seconds: 74 },
        { name: 'e2e-tests', state: 'running', work: 'Run the browser tests' },
        { name: 'preview', state: 'waiting', waitsFor: ['e2e-tests'] },
    ]),
};

Object.assign(sso, { pullRequest: SSO_PR, ci: SSO_CI });

const TIMEZONE_PR = pull(214, 'fix(reports): start the day in the workspace time zone', 'timezone-fix', {
    state: 'merged',
    headCommit: MERGE.sha,
    updatedAt: ago(52),
});
const mergedAt = ago(52);
const DEPLOY: CiRun = {
    url: TIMEZONE_PR.url,
    title: `#214 ${TIMEZONE_PR.title}`,
    state: 'passed',
    startedAt: mergedAt,
    finishedAt: mergedAt + 214_000,
    afterMerge: true,
    mergedInto: 'main',
    jobs: ciJobs(mergedAt, [
        { name: 'build', state: 'passed', seconds: 72 },
        { name: 'deploy-staging', state: 'passed', from: 74, seconds: 41, work: 'Deploy to staging' },
        { name: 'smoke-tests', state: 'passed', from: 117, seconds: 38 },
        { name: 'deploy-production', state: 'passed', from: 157, seconds: 57, work: 'Deploy to production' },
    ]),
};

const timezone: DemoCheckout = {
    branch: 'timezone-fix',
    commits: [],
    history: HISTORY,
    uncommitted: [],
    unpushed: 0,
    pullRequest: TIMEZONE_PR,
    ci: DEPLOY,
};

const VIEWS_TREE = worktree('wks_views', FOLDER, `${TREES}/saved-views`, 'saved-views');
const SSO_TREE = worktree('wks_sso', FOLDER, `${TREES}/sso`, 'sso');
const DARK_TREE = worktree('wks_dark', FOLDER, `${TREES}/dark-charts`, 'dark-charts');
export const DARK_CHAT = 'cht_dark';
export const DARK_PLACE = { projectId: ORBIT, folderId: FOLDER, workspaceId: DARK_TREE.id };
export const ORBIT_PLACE = { projectId: ORBIT, folderId: FOLDER };
export const SERVER_CHAT = 'cht_load';
const TIMEZONE_TREE = worktree('wks_timezone', FOLDER, `${TREES}/timezone-fix`, 'timezone-fix');

const PLAN_DOC = `# New dashboard

## Goal

People open the dashboard and see how the week went in under a second.

## Stages

- [x] Metrics API with a period
- [x] Tiles and charts
- [ ] Tests and a check in the browser
- [ ] Release note

## Decisions

| Question | Decision |
| --- | --- |
| Which periods? | Week, month and year |
| What do we compare with? | The period before |
| Where is the slow part? | One query per metric, so they run together |
`;

const DOCS = {
    'overview.md': `# How Orbit works

A small script on your site sends visits to the API. The API writes them in batches, and the dashboard reads metrics that are counted once a minute.

- [Events](events.md): what we store
- [Metrics](metrics.md): how the numbers are counted
`,
    'events.md': `# Events

| Field | What it is |
| --- | --- |
| \`name\` | What happened, such as \`order.paid\` |
| \`at\` | When it happened, in UTC |
| \`person\` | A random id, never an email |

We keep events for a year on the Team plan.
`,
    'metrics.md': `# Metrics

A metric is a number for a period and its change against the period before. A day starts in the time zone of the workspace.
`,
};

export function addOrbit(computer: DeviceBuilder, link: { backendId: string; spaceId: string }): void {
    computer.space(
        { id: ORBIT, name: 'Orbit', taskPrefix: 'ORB', position: 1, folders: [{ id: FOLDER, path: PATH }] },
        link
    );
    computer.repository(
        PATH,
        REMOTE,
        { branch: 'main', commits: [], history: HISTORY, uncommitted: DASHBOARD_FILES, unpushed: 0 },
        {
            worktrees: [
                { path: VIEWS_TREE.path, checkout: views },
                { path: SSO_TREE.path, checkout: sso },
                { path: TIMEZONE_TREE.path, checkout: timezone },
                {
                    path: DARK_TREE.path,
                    checkout: { branch: 'dark-charts', commits: [], history: HISTORY, uncommitted: [] },
                },
            ],
            files: ORBIT_FILES,
            icon: ORBIT_ICON,
            servers: [
                { name: 'web', command: 'bun run dev', port: 5173, running: true },
                { name: 'api', command: 'bun run api', port: 4000, running: true },
                { name: 'storybook', command: 'bun run storybook', port: 6006, running: false },
            ],
        }
    );
    computer.data.docs[PATH] = DOCS;
    computer.data.briefback[PATH] = { 'dashboard/plan.md': PLAN_DOC };

    computer.device.images['demo-shot-dashboard'] = 'images/dashboard.svg';
    computer.device.pages['5173'] = 'images/dashboard.svg';

    addLaunch(computer);
    addQuestions(computer);
    addWorktrees(computer);
}

function addLaunch(computer: DeviceBuilder): void {
    computer.chat({
        id: LAUNCH_CHAT,
        projectId: ORBIT,
        folderId: FOLDER,
        title: 'Launch the new dashboard',
        engine: 'claude',
        model: 'opus',
        effort: 'high',
        status: 'running',
        run: {
            context: { used: 86_000, size: 500_000 },
            workPlan: {
                steps: [
                    { title: 'Read how the dashboard works now', status: 'completed' },
                    { title: 'Build the metrics API and the tiles', status: 'completed' },
                    { title: 'Run the tests', activeTitle: 'Running the tests', status: 'in_progress' },
                    { title: 'Check the page in the browser', activeTitle: 'Checking the page', status: 'pending' },
                    { title: 'Write the summary', activeTitle: 'Writing the summary', status: 'pending' },
                ],
            },
        },
        entries: [
            [
                18,
                user(
                    'Rebuild the dashboard: tiles with the change against the last period, charts under them, and it has to feel instant. Split the work if it helps.'
                ),
            ],
            [
                17.9,
                thinks(
                    6,
                    'The dashboard is one component with one request. I should see where the time goes before I decide how to split it.'
                ),
            ],
            [17.8, read('src/dashboard/Dashboard.tsx')],
            [17.7, grep('/api/stats', 'src server', 'src/dashboard/Dashboard.tsx:6\nserver/index.ts:14')],
            [
                17.6,
                agent(
                    'agent-map',
                    'Explore',
                    'Find what makes the dashboard slow',
                    'Find every query behind GET /api/stats and measure each one. Report the slow ones with the file and the line.',
                    { output: 'Three queries run one after another in server/metrics.ts. Together they take 2.1 s.' }
                ),
            ],
            [15.9, says(launchPlan)],
            [15.7, spawn('Metrics API with periods', 'metrics.md')],
            [15.6, spawn('Dashboard tiles and charts', 'tiles.md')],
            [
                6,
                user('2 threads finished', {
                    from: {
                        kind: 'threadNotice',
                        threads: [
                            {
                                chatId: 'cht_metrics',
                                title: 'Metrics API with periods',
                                outcome: 'finished',
                                text: 'The three queries run together now: 380 ms instead of 2.1 s. `GET /api/metrics?period=week` answers each metric with its change.',
                            },
                            {
                                chatId: 'cht_tiles',
                                title: 'Dashboard tiles and charts',
                                outcome: 'finished',
                                text: 'Three tiles, a grid of charts and the period switch. Each part has its own loading state.',
                            },
                        ],
                    },
                }),
            ],
            [
                5.6,
                says(
                    'Both parts are in and fit together. Two sub-agents now review the code and write the missing tests, while I run the ones we have.'
                ),
            ],
            [
                5.4,
                edit(
                    'src/data/format.ts',
                    "export const money = (value: number) => '$' + value.toFixed(2);",
                    FORMAT_AFTER.trim()
                ),
            ],
            [
                2.1,
                agent(
                    'agent-review',
                    'code-reviewer',
                    'Review the new dashboard',
                    'Review the uncommitted changes in src/dashboard and server/metrics.ts. Look for wrong numbers first, then for loading and empty states.'
                ),
            ],
            [
                1.9,
                agent(
                    'agent-tests',
                    'general-purpose',
                    'Write tests for the tiles',
                    'Write tests for MetricTile and PeriodSwitch: a value going up, a value going down, and the loading state.'
                ),
            ],
            [0.3, bash('bun run test', 'Run the tests', undefined, { state: 'running', toolCallId: 'launch-tests' })],
        ],
        subagents: [
            {
                id: 'run_map',
                call: 'agent-map',
                type: 'Explore',
                title: 'Find what makes the dashboard slow',
                status: 'succeeded',
                from: 17.6,
                to: 16,
                result: 'Three queries run one after another in server/metrics.ts. Together they take 2.1 s.',
                entries: [
                    [17.6, user('Find every query behind GET /api/stats and measure each one.')],
                    [
                        17.3,
                        grep('db.query', 'server', 'server/metrics.ts:4\nserver/metrics.ts:9\nserver/metrics.ts:15'),
                    ],
                    [
                        16.6,
                        bash(
                            'bun scripts/explain.ts server/metrics.ts',
                            'Measure the queries',
                            'visitors 640 ms\norders 710 ms\nrevenue 750 ms'
                        ),
                    ],
                    [16, says('Three queries run one after another in `server/metrics.ts`. Together they take 2.1 s.')],
                ],
            },
            {
                id: 'run_review',
                call: 'agent-review',
                type: 'code-reviewer',
                title: 'Review the new dashboard',
                status: 'running',
                from: 2.1,
                entries: [
                    [2.1, user('Review the uncommitted changes in src/dashboard and server/metrics.ts.')],
                    [
                        1.9,
                        bash(
                            'git diff --stat',
                            'See what changed',
                            '6 files changed, 142 insertions(+), 13 deletions(-)'
                        ),
                    ],
                    [1.4, read('server/metrics.ts')],
                    [
                        0.9,
                        says(
                            'The numbers match the old endpoint. A period with no data gives 0% instead of dividing by zero. Now the empty states.'
                        ),
                    ],
                    [0.4, tool('Read', { file_path: 'src/dashboard/ChartGrid.tsx' }, { state: 'running' })],
                ],
                rest: { canStopAlone: true },
            },
            {
                id: 'run_tests',
                call: 'agent-tests',
                title: 'Write tests for the tiles',
                status: 'running',
                from: 1.9,
                entries: [
                    [1.9, user('Write tests for MetricTile and PeriodSwitch.')],
                    [1.6, read('src/dashboard/MetricTile.tsx')],
                    [
                        0.8,
                        write(
                            'src/dashboard/MetricTile.test.tsx',
                            "test('shows a drop with its sign', () => {\n    render(<MetricTile label=\"Orders\" metric={{ value: 90, change: -0.1 }} isLoading={false} />);\n\n    expect(screen.getByText('-10.0%')).toBeVisible();\n});"
                        ),
                    ],
                    [0.3, bash('bun run test MetricTile', 'Run the new tests', undefined, { state: 'running' })],
                ],
                rest: { canStopAlone: true },
            },
        ],
    });
    computer.chat({
        id: 'cht_metrics',
        projectId: ORBIT,
        folderId: FOLDER,
        parent: LAUNCH_CHAT,
        title: 'Metrics API with periods',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        status: 'succeeded',
        entries: [
            [
                15.7,
                user(
                    'Replace GET /api/stats with GET /api/metrics?period=week|month|year. Each metric needs its value and its change against the period before. Keep it under 500 ms.',
                    { from: { kind: 'thread', chatId: LAUNCH_CHAT, title: 'Launch the new dashboard' } }
                ),
            ],
            [15.2, read('server/metrics.ts')],
            [
                12.4,
                edit(
                    'server/metrics.ts',
                    "const [row] = await db.query('select count(*) as visitors from visits');",
                    'const [current, previous] = await Promise.all([\n    db.metrics({ from }),\n    db.metrics(previousPeriod(from, period)),\n]);'
                ),
            ],
            [9.2, bash('bun run test server', 'Run the server tests', '19 passed (1.42s)')],
            [
                8.8,
                says(
                    'The three queries run together now: **380 ms** instead of 2.1 s. `GET /api/metrics?period=week` answers each metric with its change.'
                ),
            ],
        ],
    });
    computer.chat({
        id: 'cht_tiles',
        projectId: ORBIT,
        folderId: FOLDER,
        parent: LAUNCH_CHAT,
        title: 'Dashboard tiles and charts',
        engine: 'cursor',
        model: 'default',
        status: 'succeeded',
        entries: [
            [
                15.6,
                user('Build the tiles, the charts and the period switch from the design. Each part loads on its own.', {
                    from: { kind: 'thread', chatId: LAUNCH_CHAT, title: 'Launch the new dashboard' },
                }),
            ],
            [14.8, read('src/dashboard/Dashboard.tsx')],
            [
                11,
                write(
                    'src/dashboard/MetricTile.tsx',
                    'export function MetricTile({ label, metric, isLoading, format }: MetricTileProps) {\n    if (isLoading || !metric) return <Skeleton height={96} />;\n    // ...\n}'
                ),
            ],
            [
                8,
                write(
                    'src/dashboard/ChartGrid.tsx',
                    'export function ChartGrid({ series = [], period }: ChartGridProps) {\n    // ...\n}'
                ),
            ],
            [6.1, says('Three tiles, a grid of charts and the period switch. Each part has its own loading state.')],
        ],
    });
    computer.outputs(ORBIT, LAUNCH_CHAT, FOLDER, ['.briefback/dashboard/plan.md', 'README.md']);
}

function addQuestions(computer: DeviceBuilder): void {
    computer.chat({
        id: 'cht_pricing',
        projectId: ORBIT,
        folderId: FOLDER,
        title: 'Pick a pricing page',
        engine: 'claude',
        model: 'fable',
        effort: 'high',
        status: 'waiting_user',
        run: { statusReason: 'Asked which pricing page to build' },
        entries: [
            [11, user('We need a pricing page. Show me a few directions before you write any code.')],
            [
                10.6,
                read(
                    'server/billing/plans.ts',
                    "export const plans = [{ id: 'free' }, { id: 'team', price: 18 }, { id: 'scale', price: 32 }];"
                ),
            ],
            [
                10.2,
                thinks(
                    9,
                    'Three plans that differ by features. Cards, a table and a calculator are really different pages, so it is worth showing all three.'
                ),
            ],
            [
                9.5,
                says(
                    'I drew three directions with your real plans. The previews are live, so you can move the slider in the last one.'
                ),
            ],
            [
                9.4,
                {
                    kind: 'question',
                    questionId: 'q-pricing',
                    title: 'Which pricing page should I build?',
                    acceptsNote: true,
                    options: [],
                    questions: [
                        {
                            id: 'layout',
                            prompt: 'Which pricing page should I build?',
                            options: [
                                {
                                    id: 'cards',
                                    label: 'Three cards',
                                    description: 'The quickest to read, one plan stands out',
                                    recommended: true,
                                    preview: CARDS,
                                },
                                {
                                    id: 'table',
                                    label: 'Comparison table',
                                    description: 'Every difference in one place',
                                    preview: TABLE,
                                },
                                {
                                    id: 'slider',
                                    label: 'Calculator',
                                    description: 'People see their own price first',
                                    preview: SLIDER,
                                },
                            ],
                        },
                    ],
                },
            ],
        ],
    });
    computer.chat({
        id: 'cht_import',
        projectId: ORBIT,
        folderId: FOLDER,
        title: 'Plan the CSV import',
        engine: 'antigravity',
        model: 'gemini-pro',
        status: 'waiting_user',
        run: { statusReason: 'Asked how the import should work' },
        entries: [
            [31, user('Plan an import of old data from CSV files. Ask me whatever you need first.')],
            [30, grep('createReadStream|multer', 'server', 'server/upload.ts:3')],
            [
                29,
                says('The upload is already there, so this is about reading the files. Three answers settle the plan.'),
            ],
            [
                28.8,
                {
                    kind: 'question',
                    questionId: 'q-import',
                    title: 'How should the import work?',
                    acceptsNote: true,
                    options: [],
                    questions: [
                        {
                            id: 'size',
                            prompt: 'How large are the files?',
                            options: [
                                {
                                    id: 'small',
                                    label: 'Up to 10 MB',
                                    description: 'Can be read in one go while the person waits',
                                },
                                {
                                    id: 'large',
                                    label: 'Up to 1 GB',
                                    description: 'Needs a job in the background and a progress bar',
                                    recommended: true,
                                },
                            ],
                        },
                        {
                            id: 'columns',
                            prompt: 'Which columns do we need to recognize?',
                            multiSelect: true,
                            options: [
                                { id: 'date', label: 'Date', recommended: true },
                                { id: 'event', label: 'Event name', recommended: true },
                                { id: 'person', label: 'Person' },
                                { id: 'amount', label: 'Amount' },
                            ],
                        },
                        {
                            id: 'errors',
                            prompt: 'What happens to a row that can’t be read?',
                            options: [
                                {
                                    id: 'skip',
                                    label: 'Skip it and list it at the end',
                                    description: 'The rest of the file still goes in',
                                    recommended: true,
                                },
                                {
                                    id: 'stop',
                                    label: 'Stop the import',
                                    description: 'Nothing goes in until the file is right',
                                },
                            ],
                        },
                    ],
                },
            ],
        ],
    });
    computer.chat({
        id: 'cht_revenue',
        projectId: ORBIT,
        folderId: FOLDER,
        title: 'Revenue report',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        status: 'succeeded',
        unread: true,
        entries: [
            [74, user('How did the last quarter go? Show me the revenue by plan.')],
            [
                73.5,
                bash(
                    'bun scripts/revenue.ts --from 2026-07 --by plan',
                    'Read the revenue by plan',
                    'month,team,scale\n2026-07,31200,18400\n2026-08,33100,20900\n…'
                ),
            ],
            [73, says(revenue)],
            [41, user('Nice. Can you give me something to estimate what a new team would pay?')],
            [40.6, read('server/billing/plans.ts')],
            [40, says(estimate)],
        ],
    });
}

function addWorktrees(computer: DeviceBuilder): void {
    computer.chat({
        id: DARK_CHAT,
        projectId: ORBIT,
        workspace: DARK_TREE,
        title: 'Dark theme for the charts',
        engine: 'grok',
        model: 'grok-code',
        status: 'running',
        run: {
            context: { used: 31_000, size: 256_000 },
            workPlan: {
                steps: [
                    { title: 'Find where the colors are', status: 'completed' },
                    { title: 'Add the dark colors', activeTitle: 'Adding the dark colors', status: 'in_progress' },
                    { title: 'Let the charts follow them', activeTitle: 'Changing the charts', status: 'pending' },
                    { title: 'Test and commit', activeTitle: 'Testing', status: 'pending' },
                ],
            },
        },
        entries: [
            [2, user('The dashboard is blinding at night. Make it follow the dark theme of the system, charts too.')],
            [1.9, prepared(DARK_TREE, `${MERGE.shortSha} ${MERGE.subject}`)],
            [1.4, grep('#[0-9a-f]{6}', 'src styles', 'styles/tokens.css:2\nstyles/tokens.css:3\nstyles/tokens.css:5')],
            [
                0.6,
                says(
                    'All the colors are in one file, so the page is easy. The charts are drawn on a canvas and need to read them.'
                ),
            ],
            [0.2, tool('Read', { file_path: 'styles/tokens.css' }, { state: 'running', toolCallId: 'dark-read' })],
        ],
    });
    computer.chat({
        id: 'cht_views',
        projectId: ORBIT,
        workspace: VIEWS_TREE,
        title: 'Saved views for reports',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        status: 'succeeded',
        chat: { lastRun: { startTree: views.commits[0]!.sha, endTree: 'working', seq: 90, at: ago(9) } },
        entries: [
            [46, user('Let people save the filters of a report as a view, and share it with the team.')],
            [45.9, prepared(VIEWS_TREE, `${MERGE.shortSha} ${MERGE.subject}`)],
            [44, read('src/reports/Reports.tsx')],
            [
                39,
                write(
                    'src/views/ViewStore.ts',
                    'export class ViewStore {\n    #views = new Map<string, SavedView>();\n    // ...\n}'
                ),
            ],
            [
                38,
                bash(
                    'git commit -m "feat(views): keep the filters and the order of a report"',
                    'Commit the store',
                    '[saved-views] 2 files changed, 41 insertions(+)'
                ),
            ],
            [
                24,
                bash(
                    'git commit -m "feat(views): pick a saved view in reports"',
                    'Commit the menu',
                    '[saved-views] 2 files changed, 26 insertions(+), 3 deletions(-)'
                ),
            ],
            [23.5, says('Views work end to end: save, pick and share. They are in two commits on `saved-views`.')],
            [14, user('What if the server refuses to save one?')],
            [13.6, thinks(4, 'The store changes its own copy first and never puts it back.')],
            [
                12,
                edit(
                    'src/views/ViewStore.ts',
                    "this.#views.set(view.id, view);\nawait this.api.put('/views/' + view.id, view);",
                    "const before = this.#views.get(view.id);\n\nthis.#views.set(view.id, view);\n\ntry {\n    await this.api.put('/views/' + view.id, view);\n} catch (error) {\n    if (before) this.#views.set(view.id, before);\n    else this.#views.delete(view.id);\n\n    throw error;\n}"
                ),
            ],
            [10, bash('bun run test views', 'Run the tests of the views', '6 passed (0.38s)')],
            [
                9,
                says(
                    'Good catch: the list kept a view that was never saved. Now the old one comes back and the person sees the error. I added a test for it. These two files are not committed yet.'
                ),
            ],
        ],
    });
    computer.chat({
        id: 'cht_sso',
        projectId: ORBIT,
        workspace: SSO_TREE,
        title: 'Sign in with SSO',
        engine: 'claude',
        model: 'opus',
        effort: 'high',
        status: 'succeeded',
        pullRequests: [SSO_PR],
        ci: [{ ...SSO_CI, id: 'ci_sso', kind: 'checks' }],
        entries: [
            [34, user('Add single sign-on for the Scale plan and open a pull request when the tests pass.')],
            [33.9, prepared(SSO_TREE, `${BEFORE_MERGE[0]!.shortSha} ${BEFORE_MERGE[0]!.subject}`)],
            [
                32,
                thinks(
                    7,
                    'OpenID Connect covers every provider they asked for. The state has to belong to the session, or a callback could be replayed.'
                ),
            ],
            [
                30,
                write(
                    'server/auth/sso.ts',
                    "sso.get('/sso/:workspace', async (request, response) => {\n    // ...\n});"
                ),
            ],
            [
                18,
                edit(
                    'src/auth/Login.tsx',
                    '<PasswordForm />',
                    "<PasswordForm />\n<Divider>or</Divider>\n<Button href={'/sso/' + workspace}>Continue with SSO</Button>"
                ),
            ],
            [7, bash('bun run test auth', 'Run the tests of the sign-in', '14 passed (0.91s)')],
            [3, bash('git push -u origin sso', 'Push the branch', "branch 'sso' set up to track 'origin/sso'")],
            [
                2,
                bash(
                    'gh pr create --base main --title "feat(auth): sign in with SSO"',
                    'Open the pull request',
                    SSO_PR.url
                ),
            ],
            [
                1.6,
                says(
                    `The pull request is open: [#218](${SSO_PR.url}). It works with Okta, Entra and Google, and a callback from another session is refused.\n\nThe checks are running. I'll look at them if one fails.`
                ),
            ],
        ],
    });
    computer.chat({
        id: 'cht_timezone',
        projectId: ORBIT,
        workspace: TIMEZONE_TREE,
        title: 'Fix the time zone drift',
        engine: 'cursor',
        model: 'default',
        status: 'succeeded',
        pullRequests: [TIMEZONE_PR],
        ci: [{ ...DEPLOY, id: 'ci_timezone', kind: 'checks' }],
        entries: [
            [96, user('A customer in Sydney sees yesterday’s orders in today’s report. Find out why.')],
            [95, grep('startOfDay', 'server', 'server/period.ts:1\nserver/metrics.ts:8')],
            [
                92,
                says(
                    'The day starts where the **server** runs, so Sydney is 10 hours off. It has to start in the time zone of the workspace.'
                ),
            ],
            [
                88,
                edit(
                    'server/period.ts',
                    'return new Date(date.getFullYear(), date.getMonth(), date.getDate());',
                    "const day = new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);\n\nreturn zonedTime(day, timeZone);"
                ),
            ],
            [80, bash('bun run test period', 'Run the tests of the periods', '11 passed (0.22s)')],
            [
                78,
                says(
                    `Fixed, with tests for Sydney, Lisbon and a day when the clocks change. The pull request is [#214](${TIMEZONE_PR.url}).`
                ),
            ],
            [
                48,
                user('', {
                    from: { kind: 'ci', title: DEPLOY.title, url: DEPLOY.url, state: 'passed', merged: true },
                }),
            ],
            [
                47.8,
                says('It is merged and live in production. The report for the Sydney workspace shows the right day.'),
            ],
        ],
    });
}

/* The build server */

const SERVER_FOLDER = 'fld_orbit_server';
const SERVER_PATH = '/srv/orbit';

const cache: DemoCheckout = {
    branch: 'query-cache',
    commits: [commit(26, 'perf(db): keep the answers of slow queries for a minute', CACHE_FILES)],
    history: HISTORY,
    uncommitted: [],
    unpushed: 0,
};
const CACHE_PR = pull(221, 'perf(db): keep the answers of slow queries', 'query-cache', {
    headCommit: headOf(cache),
    mergeability: 'blocked',
    checks: { state: 'failing', passing: 3, failing: 1, pending: 0, skipped: 1 },
});
const cacheStart = NOW - 11 * MINUTE;
const CACHE_CI: CiRun = {
    url: CACHE_PR.url,
    title: `#221 ${CACHE_PR.title}`,
    state: 'failed',
    startedAt: cacheStart,
    finishedAt: cacheStart + 131_000,
    canRerun: true,
    jobs: ciJobs(cacheStart, [
        { name: 'lint', state: 'passed', seconds: 29 },
        { name: 'typecheck', state: 'passed', seconds: 51 },
        {
            name: 'integration-tests',
            state: 'failed',
            seconds: 131,
            work: 'Run the tests with a database',
            failure: [
                'FAIL server/metrics.test.ts > counts an order right after it is paid',
                'AssertionError: expected 41 to be 42',
                '    at server/metrics.test.ts:58:31',
            ],
        },
        { name: 'build', state: 'passed', seconds: 66 },
        { name: 'preview', state: 'skipped' },
    ]),
};

Object.assign(cache, { pullRequest: CACHE_PR, ci: CACHE_CI });

const CACHE_TREE = worktree(
    'wks_cache',
    SERVER_FOLDER,
    '/home/deploy/.clowdy/worktrees/orbit/query-cache',
    'query-cache'
);

export function addOrbitServer(server: DeviceBuilder, link: { backendId: string; spaceId: string }): void {
    server.space(
        {
            id: ORBIT_SERVER,
            name: 'Orbit',
            taskPrefix: 'ORB',
            position: 1,
            folders: [{ id: SERVER_FOLDER, path: SERVER_PATH }],
        },
        link
    );
    server.repository(
        SERVER_PATH,
        REMOTE,
        { branch: 'main', commits: [], history: HISTORY, uncommitted: [], unpushed: 0 },
        {
            worktrees: [{ path: CACHE_TREE.path, checkout: cache }],
            files: ORBIT_FILES,
            icon: ORBIT_ICON,
            servers: [{ name: 'staging', command: 'bun run api', port: 4000, running: true }],
        }
    );
    server.chat({
        id: 'cht_postgres',
        projectId: ORBIT_SERVER,
        folderId: SERVER_FOLDER,
        title: 'Upgrade Postgres',
        engine: 'claude',
        model: 'opus',
        effort: 'high',
        status: 'waiting_user',
        run: { statusReason: 'Waiting for your approval' },
        chat: { mode: 'default' },
        entries: [
            [16, user('Move the staging database to Postgres 18. Ask me before anything that stops it.')],
            [15.6, bash('psql -c "select version()"', 'Check the version', 'PostgreSQL 16.4 on x86_64-pc-linux-gnu')],
            [15, bash('pg_dumpall > /backup/staging.sql', 'Back up the database', 'Done in 48 s, 2.3 GB')],
            [12, bash('pg_upgrade --check', 'Check that the upgrade can run', 'Clusters are compatible')],
            [
                11.8,
                says(
                    'The backup is ready and the check found no problems. The next command stops staging for about two minutes.'
                ),
            ],
            [
                11.7,
                {
                    kind: 'approval',
                    approvalId: 'ap-postgres',
                    title: 'Stop staging and upgrade the database',
                    subject: {
                        kind: 'command',
                        command: 'sudo systemctl stop postgresql && pg_upgrade --link --jobs 4',
                        cwd: SERVER_PATH,
                    },
                    decisions: ['allow_once', 'allow_always', 'reject'],
                    state: 'open',
                },
            ],
        ],
    });
    server.chat({
        id: 'cht_load',
        projectId: ORBIT_SERVER,
        folderId: SERVER_FOLDER,
        title: 'Nightly load test',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        status: 'waiting_background',
        run: {
            statusReason: 'Waiting for background work',
            background: [
                { id: 'bg-k6', kind: 'command', title: 'k6 run load/overnight.js', canStopAlone: true },
                { id: 'bg-watch', kind: 'command', title: 'bun scripts/watch-memory.ts' },
            ],
        },
        entries: [
            [63, user('Load test the API overnight and tell me if the memory grows.')],
            [
                62,
                bash('k6 run load/overnight.js', 'Start the load test', 'Command running in background with ID: bg-k6'),
            ],
            [
                61.5,
                bash(
                    'bun scripts/watch-memory.ts',
                    'Watch the memory',
                    'Command running in background with ID: bg-watch'
                ),
            ],
            [
                61,
                says(
                    'Both are running in the background. So far it holds **1,200 requests a second** with no errors, and the memory stays at 310 MB. I’ll write here when it ends or when something changes.'
                ),
            ],
        ],
    });
    server.chat({
        id: 'cht_cache',
        projectId: ORBIT_SERVER,
        workspace: CACHE_TREE,
        title: 'Cache slow queries',
        engine: 'grok',
        model: 'grok-code',
        status: 'succeeded',
        unread: true,
        pullRequests: [CACHE_PR],
        ci: [{ ...CACHE_CI, id: 'ci_cache', kind: 'checks' }],
        entries: [
            [37, user('The same three queries take most of the database time. Keep their answers for a minute.')],
            [36.9, prepared(CACHE_TREE, `${MERGE.shortSha} ${MERGE.subject}`)],
            [
                30,
                write(
                    'server/cache.ts',
                    'export async function cached<T>(sql: string, params: unknown[], run: () => Promise<T>): Promise<T> {\n    // ...\n}'
                ),
            ],
            [
                26,
                bash(
                    'gh pr create --base main --title "perf(db): keep the answers of slow queries"',
                    'Open the pull request',
                    CACHE_PR.url
                ),
            ],
            [
                25,
                says(
                    `The pull request is open: [#221](${CACHE_PR.url}). The database does 70% less work in the load test.`
                ),
            ],
            [8, user('', { from: { kind: 'ci', title: CACHE_CI.title, url: CACHE_CI.url, state: 'failed' } })],
            [
                7,
                says(
                    'One test fails, and it is right: an order that was just paid is missing for a minute. The cache has to drop the orders when one is paid. Should I do that, or leave orders out of the cache?'
                ),
            ],
        ],
    });
}

/* The Mac mini */

export function addOrbitMini(mini: DeviceBuilder, link: { backendId: string; spaceId: string }): void {
    mini.space(
        {
            id: ORBIT_MINI,
            name: 'Orbit',
            taskPrefix: 'ORB',
            position: 1,
            folders: [{ id: 'fld_orbit_ios', path: '/Users/build/orbit-ios' }],
        },
        link
    );
    mini.repository(
        '/Users/build/orbit-ios',
        'git@github.com:northwind/orbit-ios.git',
        {
            branch: 'main',
            commits: [],
            history: [commit(60 * 30, 'feat: show the week on the lock screen', [], 'mia')],
            uncommitted: [],
            unpushed: 0,
        },
        {
            files: {
                'README.md': '# Orbit for iPhone\n',
                'Orbit/App.swift':
                    'import SwiftUI\n\n@main\nstruct OrbitApp: App {\n    var body: some Scene {\n        WindowGroup { DashboardView() }\n    }\n}\n',
            },
            icon: ORBIT_ICON,
        }
    );
    mini.chat({
        id: 'cht_ios',
        projectId: ORBIT_MINI,
        folderId: 'fld_orbit_ios',
        title: 'TestFlight build',
        engine: 'opencode',
        model: 'glm',
        status: 'succeeded',
        entries: [
            [140, user('Build 3.2 for TestFlight.')],
            [139, bash('xcodebuild archive -scheme Orbit', 'Build the archive', '** ARCHIVE SUCCEEDED ** [214.6 sec]')],
            [
                134,
                bash(
                    'xcrun altool --upload-app -f Orbit.ipa',
                    'Send it to TestFlight',
                    'No errors uploading Orbit.ipa'
                ),
            ],
            [133, says('Build **3.2 (118)** is on TestFlight. Apple usually takes about 10 minutes to process it.')],
        ],
    });
}
