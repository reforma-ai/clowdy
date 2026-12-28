import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { updateChatPullRequestTriage } from '../src/db/chatPullRequests';
import { listCiRuns } from '../src/db/ciRuns';
import { linkChatPullRequest, unlinkChatPullRequest } from '../src/domain/chatPullRequests';
import { createChat } from '../src/domain/chats';
import { CiRuns, chatCiRuns, MAX_CI_WAKES, waitsForCi } from '../src/runs/ciRuns';
import { cleanTempDirs, Harness, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { AutopilotPolicy, Chat, CiJob, CiState } from '@clowdy/protocol';
import type { CiSnapshot } from '../src/git/ciRuns';
import type { CiSource } from '../src/runs/ciRuns';

afterAll(cleanTempDirs);

const RUN_URL = 'https://github.com/acme/app/actions/runs/7';
const PR_URL = 'https://github.com/acme/app/pull/12';

const job = (id: string, state: CiState, over: Partial<CiJob> = {}): CiJob => ({
    id,
    name: `job ${id}`,
    state,
    steps: [],
    ...over,
});

function snapshot(state: CiState, over: Partial<CiSnapshot> = {}): CiSnapshot {
    const failed = state === 'failed' || state === 'cancelled';

    return {
        title: 'Release',
        url: RUN_URL,
        state,
        startedAt: 1,
        jobs: [job('1', state)],
        commit: 'c1',
        attempt: 1,
        runIds: [7],
        failedRunIds: failed ? [7] : [],
        ...(state !== 'running' && state !== 'waiting' && { finishedAt: 2 }),
        ...over,
    };
}

const checks = (state: CiState, over: Partial<CiSnapshot> = {}): CiSnapshot =>
    snapshot(state, { title: '#12 Fix login', url: PR_URL, attempt: undefined, ...over });

describe('CiRuns', () => {
    let h: Harness;
    let ci: CiRuns;
    let now: number;
    let run: CiSnapshot | Error;
    let pullRequest: CiSnapshot | undefined;
    let reads: number;
    let reran: number[][];
    const wakes: string[] = [];
    let release: (() => void) | undefined;

    const source: CiSource = {
        readRun: async () => {
            reads++;
            if (run instanceof Error) throw run;
            return run;
        },
        readChecks: async () => {
            reads++;
            return pullRequest;
        },
        rerunFailed: async (_place, _repo, ids) => {
            reran.push([...ids]);
        },
        repoOf: async (_place, link) =>
            link.url.startsWith('https://github.com/') ? { host: 'github.com', owner: 'acme', name: 'app' } : undefined,
    };

    const serviceOf = () => new CiRuns({ ...h.daemon.services, source, now: () => now, prTriage: undefined });

    beforeEach(async () => {
        wakes.length = 0;
        reads = 0;
        reran = [];
        run = snapshot('running');
        pullRequest = undefined;
        release = undefined;
        now = Date.now();
        h = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* (turn) {
                        wakes.push(turn.options.prompt);
                        if (release === undefined && turn.options.prompt.includes('work for a while'))
                            await new Promise<void>(resolve => {
                                release = resolve;
                            });
                        yield { type: 'done', result: 'ok' };
                    })
                ),
                prTriage: false,
            }
        );
        ci = serviceOf();
    });

    afterEach(async () => {
        release?.();
        ci.stop();
        await h.stop().catch(() => undefined);
    });

    function chatWith(policy: AutopilotPolicy = defaultAutopilotPolicy('off')): Chat {
        const project = h.openRepo();

        return createChat(h.store, {
            projectId: project.id,
            title: 'Ship it',
            mode: policy.level === 'off' ? 'default' : 'autopilot',
            autopilotPolicy: policy,
        });
    }

    /** Lets `ms` pass, then reads and tells as the timer does: once to read, once more for what was new. */
    async function pass(ms: number): Promise<void> {
        now += ms;
        await ci.sweep();
        await ci.sweep();
        await Bun.sleep(5);
    }

    const shown = (chat: Chat) => chatCiRuns(h.store, chat.id);
    const rests = (chat: Chat) =>
        waitFor(() => {
            const { id } = h.store.db
                .query('SELECT orchestrator_run_id AS id FROM chats WHERE id = ?')
                .get(chat.id) as {
                id: string | null;
            };
            return id !== null && h.run(id).status === 'succeeded';
        }, 'the chat rests');

    describe('a run the agent follows', () => {
        test('shows its progress and tells the agent once how it ended, with Autopilot off too', async () => {
            const chat = chatWith();

            expect(await ci.follow(chat.id, RUN_URL, 'Release 1.0')).toMatchObject({ state: 'running', kind: 'run' });
            expect(shown(chat)).toMatchObject([{ title: 'Release 1.0', state: 'running' }]);
            expect(waitsForCi(h.store, chat, now)).toBe(true);

            await pass(1000);
            expect(reads).toBe(2);
            await pass(1000);
            expect(reads).toBe(2);

            run = snapshot('failed', {
                jobs: [
                    job('1', 'failed', {
                        name: 'test',
                        steps: [{ name: 'Run tests', state: 'failed' }],
                        failure: ['expected 1 to be 2'],
                    }),
                ],
            });
            await pass(15_000);
            await waitFor(() => wakes.length === 1, 'the agent is told');
            expect(wakes[0]).toContain('The CI run “Release 1.0” at commit c1 failed');
            expect(wakes[0]).toContain('- test, step “Run tests”');
            expect(wakes[0]).toContain('> expected 1 to be 2');
            expect(waitsForCi(h.store, chat, now)).toBe(false);
            expect(shown(chat)).toMatchObject([{ state: 'failed', canRerun: true }]);

            await rests(chat);
            await pass(60_000);
            ci.stop();
            ci = serviceOf();
            await pass(60_000);
            expect(wakes).toHaveLength(1);
        });

        test('gives a result that is there already without a message', async () => {
            const chat = chatWith();
            run = snapshot('passed');

            expect(await ci.follow(chat.id, RUN_URL)).toMatchObject({ state: 'passed' });
            await pass(60_000);
            expect(wakes).toHaveLength(0);
        });

        test('waits until the agent rests, and leaves the chat when the person writes', async () => {
            const chat = chatWith();
            h.ok('chat.send', { chatId: chat.id, text: 'work for a while' });
            await waitFor(() => release, 'the agent works');
            await ci.follow(chat.id, RUN_URL);
            run = snapshot('passed');
            await pass(15_000);
            expect(shown(chat)).toMatchObject([{ state: 'passed' }]);
            expect(wakes).toHaveLength(1);

            release?.();
            await rests(chat);
            await pass(5000);
            await waitFor(() => wakes.length === 2, 'the agent is told');
            expect(wakes[1]).toContain('passed');

            await rests(chat);
            h.ok('chat.send', { chatId: chat.id, text: 'thanks' });
            expect(shown(chat)).toEqual([]);
            expect(listCiRuns(h.store.db, chat.id)).toEqual([]);
        });

        test('starts failed jobs again, and tells of the new result only', async () => {
            const chat = chatWith();
            const { id } = (await ci.follow(chat.id, RUN_URL)) as { id: string };
            run = snapshot('failed');
            await pass(15_000);
            await waitFor(() => wakes.length === 1, 'the agent is told');
            await rests(chat);

            await ci.rerun(chat.id, id);
            expect(reran).toEqual([[7]]);
            expect(shown(chat)).toMatchObject([{ state: 'running', jobs: [{ state: 'waiting' }] }]);

            // GitHub still gives the old result for a moment.
            await pass(5000);
            expect(shown(chat)).toMatchObject([{ state: 'running' }]);

            run = snapshot('passed', { attempt: 2 });
            await pass(15_000);
            await waitFor(() => wakes.length === 2, 'the agent is told of the new result');
            expect(wakes[1]).toContain('passed');
            expect(ci.rerun(chat.id, id)).rejects.toThrow('no failed jobs');
        });

        test('takes the place of the last run of the same workflow', async () => {
            const chat = chatWith();
            run = snapshot('passed');
            await ci.follow(chat.id, RUN_URL);
            run = snapshot('running', { url: `${RUN_URL}1`, runIds: [71] });
            await ci.follow(chat.id, `${RUN_URL}1`);

            expect(shown(chat)).toMatchObject([{ url: `${RUN_URL}1` }]);
        });

        test('belongs to the thread that follows it and is seen from the top-level chat', async () => {
            const chat = chatWith();
            const thread = createChat(h.store, {
                projectId: chat.projectId,
                title: 'Deploy',
                mode: 'default',
                parentChatId: chat.id,
            });
            await ci.follow(thread.id, RUN_URL);

            expect(shown(chat)).toMatchObject([{ chatId: chat.id, sourceChatId: thread.id }]);
            expect(shown(thread)).toHaveLength(1);
        });

        test('refuses what is no run, and a host the space does not work with', async () => {
            const chat = chatWith();

            expect(ci.follow(chat.id, 'https://github.com/acme/app')).rejects.toThrow('Give the address');
            expect(ci.follow(chat.id, 'https://evil.example/acme/app/actions/runs/7')).rejects.toThrow(
                "doesn't read CI"
            );
            expect(ci.follow(chat.id, '7')).rejects.toThrow('no GitHub repository');
        });

        test('is given up when it cannot be read for long, and the agent hears so', async () => {
            const chat = chatWith();
            await ci.follow(chat.id, RUN_URL);
            run = new Error('gone');
            for (let i = 0; i < 25; i++) await pass(6 * 60_000);

            await waitFor(() => wakes.length === 1, 'the agent is told');
            expect(wakes[0]).toContain('can no longer read');
            expect(shown(chat)).toEqual([]);
        });

        test('can be left', async () => {
            const chat = chatWith();
            await ci.follow(chat.id, RUN_URL);

            expect(await ci.unfollow(chat.id, '7')).toBe(true);
            expect(await ci.unfollow(chat.id, RUN_URL)).toBe(false);
            expect(shown(chat)).toEqual([]);
        });
    });

    describe('the checks of a linked pull request', () => {
        const link = (chat: Chat) => linkChatPullRequest(h.store, { chatId: chat.id, url: PR_URL });

        test('are shown for every chat, and wake the agent only with Autopilot on', async () => {
            const chat = chatWith();
            link(chat);
            pullRequest = checks('running');
            await pass(0);
            expect(shown(chat)).toMatchObject([{ kind: 'checks', state: 'running', title: '#12 Fix login' }]);

            pullRequest = checks('failed');
            await pass(15_000);
            await pass(60_000);
            expect(shown(chat)).toMatchObject([{ state: 'failed' }]);
            expect(wakes).toHaveLength(0);
        });

        test('tell the agent under Autopilot once they stay finished', async () => {
            const chat = chatWith(defaultAutopilotPolicy('safe'));
            link(chat);
            pullRequest = checks('running');
            await pass(0);
            pullRequest = checks('passed');
            await pass(15_000);
            expect(wakes).toHaveLength(0);

            // A second workflow starts only after the first one.
            pullRequest = checks('running', { jobs: [job('1', 'passed'), job('2', 'running')] });
            await pass(SLOW);
            pullRequest = checks('failed', { jobs: [job('1', 'passed'), job('2', 'failed')] });
            await pass(15_000);
            await pass(31_000);
            await waitFor(() => wakes.length === 1, 'the agent is told');
            expect(wakes[0]).toContain('The checks of #12 Fix login at commit c1 failed');
            expect(wakes[0]).toContain('Clowdy follows the new checks');
        });

        test('that ended before the chat had the pull request are old news', async () => {
            const chat = chatWith(defaultAutopilotPolicy('full'));
            link(chat);
            pullRequest = checks('failed');
            await pass(0);
            await pass(60_000);

            expect(shown(chat)).toEqual([]);
            expect(wakes).toHaveLength(0);
        });

        test('stop waking after several failures in a row, until the person writes', async () => {
            const chat = chatWith(defaultAutopilotPolicy('safe'));
            link(chat);
            pullRequest = checks('running');
            await pass(0);

            for (let i = 1; i <= MAX_CI_WAKES + 1; i++) {
                pullRequest = checks('failed', { commit: `c${i}` });
                await pass(60_000);
                await pass(31_000);
                await waitFor(() => wakes.length === Math.min(i, MAX_CI_WAKES), `wake ${i}`);
                await rests(chat);
            }

            expect(wakes.at(-1)).toContain('will not wake you for them again');
            expect(wakes.filter(text => text.includes('will not wake you'))).toHaveLength(1);

            ci.personWrote(chat.id);
            pullRequest = checks('failed', { commit: 'c9' });
            await pass(60_000);
            await pass(31_000);
            await waitFor(() => wakes.length === MAX_CI_WAKES + 1, 'the agent is told again');
        });

        test('that passed leave the word to Merge when ready when it already spoke', async () => {
            const policy = defaultAutopilotPolicy('full');
            policy.delivery.triage.mergeWhenReady = true;
            h.ok('settings.setAutopilotProfiles', { profiles: { full: preferencesFromAutopilotPolicy(policy) } });
            const chat = chatWith(policy);
            const { id } = link(chat);
            pullRequest = checks('running');
            await pass(0);
            pullRequest = checks('passed');
            await pass(15_000);
            await pass(60_000);
            expect(wakes).toHaveLength(0);

            updateChatPullRequestTriage(h.store.db, id, {
                fingerprint: JSON.stringify({ headCommit: 'c1', ready: true }),
            });
            await pass(200_000);
            expect(wakes).toHaveLength(0);
            expect(waitsForCi(h.store, chat, now)).toBe(false);
        });

        test('are told to an agent that asked, with Autopilot off, or that none started', async () => {
            const chat = chatWith();
            expect(await ci.follow(chat.id, PR_URL)).toEqual({ url: PR_URL, state: 'waiting' });
            expect(waitsForCi(h.store, chat, now)).toBe(true);
            await pass(4 * 60_000);
            await waitFor(() => wakes.length === 1, 'the agent hears that none started');
            expect(wakes[0]).toContain('No checks have started');
            await rests(chat);

            pullRequest = checks('running');
            await ci.follow(chat.id, PR_URL);
            pullRequest = checks('passed');
            await pass(15_000);
            await pass(31_000);
            await waitFor(() => wakes.length === 2, 'the agent is told');
            expect(wakes[1]).toContain('passed');
        });

        test('are followed in place of one of their runs', async () => {
            const chat = chatWith();
            link(chat);
            pullRequest = checks('running');
            run = snapshot('running', { pullRequests: [12] });

            expect(await ci.follow(chat.id, RUN_URL)).toMatchObject({ kind: 'checks', url: PR_URL });
            expect(shown(chat)).toHaveLength(1);
        });

        test('leave the chat with the pull request, or when it is merged', async () => {
            const chat = chatWith();
            link(chat);
            pullRequest = checks('running');
            await pass(0);
            pullRequest = checks('running', { closed: true });
            await pass(15_000);
            expect(shown(chat)).toEqual([]);

            unlinkChatPullRequest(h.store, chat.id, PR_URL);
            await pass(0);
            expect(listCiRuns(h.store.db, chat.id)).toEqual([]);
        });
    });
});

const SLOW = 60_000;
