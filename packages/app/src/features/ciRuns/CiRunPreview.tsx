// Temporary: sample runs for judging the design, drawn with `?ci=running|failed|passed`.
import { CiRunCard } from './CiRunCard';

import type { CiJob, CiRun, CiState, CiStep } from './ciRun';

const loadedAt = Date.now();
const at = (seconds: number) => loadedAt + seconds * 1000;

function steps(from: number, list: Array<[string, number, CiState?]>): CiStep[] {
    let clock = from;

    return list.map(([name, seconds, state = 'passed']) => {
        const startedAt = at(clock);
        clock += seconds;
        if (state === 'waiting') return { name, state };

        return { name, state, startedAt, ...(state !== 'running' && { finishedAt: at(clock) }) };
    });
}

const job = (
    name: string,
    state: CiState,
    from: number,
    seconds: number | undefined,
    list: CiStep[],
    rest?: Partial<CiJob>
): CiJob => ({
    id: name,
    name,
    state,
    startedAt: at(from),
    ...(seconds !== undefined && { finishedAt: at(from + seconds) }),
    steps: list,
    ...rest,
});

const test = (from: number, seconds: number, last: CiState = 'passed') =>
    steps(from, [
        ['Set up job', 3],
        ['Check out the code', 5],
        ['Install dependencies', 11],
        ['Test the desktop shell', seconds - 22, last],
        ['Complete job', 3],
    ]);
const build = (from: number, last: CiState) =>
    steps(from, [
        ['Set up job', 2],
        ['Check out the code', 8],
        ['Install dependencies', 14],
        ['Build the app', 214],
        ['Package, sign, and notarize', 238, last],
        ...(last === 'running'
            ? ([['Upload the installers', 0, 'waiting']] as Array<[string, number, CiState]>)
            : ([['Upload the installers', 21]] as Array<[string, number]>)),
    ]);

const base = { title: 'Release shell 0.1.13', url: 'https://github.com/reforma-ai/clowdy/actions' };
const decide = job(
    'decide',
    'passed',
    -470,
    19,
    steps(-470, [
        ['Set up job', 2],
        ['Decide the version', 17],
    ])
);

const RUNS: Record<string, CiRun> = {
    running: {
        ...base,
        state: 'running',
        startedAt: at(-490),
        usualDuration: 850_000,
        jobs: [
            decide,
            job('macos-test', 'passed', -447, 138, test(-447, 138)),
            job('windows-test', 'passed', -449, 192, test(-449, 192)),
            job('windows', 'passed', -449, 172, build(-449, 'passed')),
            job('macos', 'running', -447, undefined, build(-447, 'running')),
            { id: 'publish', name: 'publish', state: 'waiting', steps: [], waitsFor: ['macos'] },
        ],
    },
    failed: {
        ...base,
        state: 'failed',
        startedAt: at(-900),
        finishedAt: at(-60),
        jobs: [
            decide,
            job('macos-test', 'failed', -447, 138, test(-447, 138, 'failed'), {
                failure: [
                    'FAIL src/main/remote/browserProxy.test.ts',
                    'gives up on a site that does not answer when the browser leaves',
                    'Error: Hook timed out in 10000ms.',
                ],
            }),
            job('windows-test', 'failed', -449, 192, test(-449, 192, 'failed')),
            job('windows', 'passed', -449, 172, build(-449, 'passed')),
            job('macos', 'passed', -447, 380, build(-447, 'passed')),
            { id: 'publish', name: 'publish', state: 'skipped', steps: [] },
        ],
    },
};
RUNS.passed = {
    ...RUNS.running!,
    state: 'passed',
    finishedAt: at(360),
    jobs: RUNS.running!.jobs.map(item => ({ ...item, state: 'passed' })),
};

export function CiRunPreview() {
    const run = RUNS[new URLSearchParams(location.search).get('ci') ?? ''];

    return run ? <CiRunCard run={run} onFix={() => undefined} onRerun={() => undefined} /> : null;
}
