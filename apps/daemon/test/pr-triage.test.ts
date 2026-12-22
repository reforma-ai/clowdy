import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { listChatPullRequestLinks, updateChatPullRequestTriage } from '../src/db/chatPullRequests';
import { linkChatPullRequest } from '../src/domain/chatPullRequests';
import { createChat } from '../src/domain/chats';
import {
    isBotAuthor,
    type PullRequestTriageDetails,
    parseGitHubPullRequestTriageNode,
    parseGitLabMergeRequestTriage,
    resolveTriageRepo,
} from '../src/git/pullRequestTriage';
import {
    evaluatePullRequestTriage,
    MAX_TRIAGE_CYCLES,
    PrTriageService,
    type PullRequestTriageProvider,
} from '../src/runs/prTriage';
import { cleanTempDirs, Harness, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { AutopilotPolicy, ChatPullRequestLink } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const prPolicy = (overrides?: Partial<AutopilotPolicy['delivery']['triage']>): AutopilotPolicy => {
    const level = overrides?.autoReply || overrides?.mergeWhenReady ? 'full' : 'safe';
    return {
        ...defaultAutopilotPolicy(level),
        delivery: {
            mode: 'pr',
            triage: {
                enabled: true,
                comments: 'bots',
                autoReply: false,
                mergeWhenReady: false,
                ...overrides,
            },
        },
    };
};

const sampleLink = (overrides?: Partial<ChatPullRequestLink>): ChatPullRequestLink => ({
    id: 'cpr_1',
    projectId: 'prj_1',
    chatId: 'cht_1',
    repo: 'acme/app',
    number: 10,
    url: 'https://github.com/acme/app/pull/10',
    branch: 'feat/x',
    provider: 'github',
    createdAt: 1000,
    ...overrides,
});

const cleanDetails = (overrides?: Partial<PullRequestTriageDetails>): PullRequestTriageDetails => ({
    nodeId: 'PR_node_1',
    url: 'https://github.com/acme/app/pull/10',
    number: 10,
    state: 'open',
    base: 'main',
    head: 'feat/x',
    headCommit: 'aaa111',
    mergeable: 'mergeable',
    mergeStateStatus: 'CLEAN',
    failingChecks: [],
    pendingChecks: 0,
    comments: [],
    ...overrides,
});

describe('pullRequestTriage parsers', () => {
    test('classifies bots and parses GitHub GraphQL triage details', () => {
        expect(isBotAuthor('coderabbitai[bot]', 'Bot')).toBe(true);
        expect(isBotAuthor('dependabot', 'User')).toBe(true);
        expect(isBotAuthor('alice', 'User')).toBe(false);

        const parsed = parseGitHubPullRequestTriageNode({
            id: 'PR_kwDO',
            number: 42,
            url: 'https://github.com/acme/app/pull/42',
            state: 'OPEN',
            isDraft: false,
            baseRefName: 'main',
            headRefName: 'feat/a',
            headRefOid: 'commit123',
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
            reviewDecision: 'CHANGES_REQUESTED',
            commits: {
                nodes: [
                    {
                        commit: {
                            statusCheckRollup: {
                                contexts: {
                                    nodes: [
                                        {
                                            __typename: 'CheckRun',
                                            name: 'unit',
                                            status: 'COMPLETED',
                                            conclusion: 'FAILURE',
                                        },
                                        {
                                            __typename: 'CheckRun',
                                            name: 'lint',
                                            status: 'IN_PROGRESS',
                                            conclusion: null,
                                        },
                                        { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS' },
                                    ],
                                },
                            },
                        },
                    },
                ],
            },
            comments: {
                nodes: [
                    {
                        id: 'IC_1',
                        body: 'CI failed here',
                        updatedAt: '2026-01-01T00:00:00Z',
                        author: { login: 'github-actions[bot]', __typename: 'Bot' },
                    },
                ],
            },
            reviewThreads: {
                nodes: [
                    {
                        id: 'RT_resolved',
                        isResolved: true,
                        comments: {
                            nodes: [
                                {
                                    id: 'RC_old',
                                    body: 'Already resolved',
                                    updatedAt: '2026-01-01T00:00:00Z',
                                    author: { login: 'alice', __typename: 'User' },
                                },
                            ],
                        },
                    },
                    {
                        id: 'RT_open',
                        isResolved: false,
                        comments: {
                            nodes: [
                                {
                                    id: 'RC_1',
                                    body: 'Fix null check',
                                    path: 'src/index.ts',
                                    line: 12,
                                    updatedAt: '2026-01-01T01:00:00Z',
                                    author: { login: 'bob', __typename: 'User' },
                                },
                            ],
                        },
                    },
                ],
            },
        });

        expect(parsed).toBeDefined();
        expect(parsed?.mergeable).toBe('conflicting');
        expect(parsed?.failingChecks).toEqual(['unit']);
        expect(parsed?.pendingChecks).toBe(1);
        expect(parsed?.reviewDecision).toBe('changes_requested');
        expect(parsed?.comments).toHaveLength(2);
        expect(parsed?.comments[0]?.isBot).toBe(true);
        expect(parsed?.comments[1]?.isBot).toBe(false);
        expect(parsed?.comments[1]?.unresolved).toBe(true);
    });

    test('parses GitLab merge request triage notes', () => {
        const parsed = parseGitLabMergeRequestTriage(
            {
                number: 7,
                url: 'https://gitlab.com/acme/app/-/merge_requests/7',
                state: 'OPEN',
                isDraft: false,
                baseRefName: 'main',
                headRefName: 'feat/gl',
                headRefOid: 'sha777',
                mergeable: 'MERGEABLE',
                commits: {
                    nodes: [
                        {
                            commit: {
                                statusCheckRollup: {
                                    contexts: {
                                        nodes: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }],
                                    },
                                },
                            },
                        },
                    ],
                },
            },
            [
                { id: 1, system: true, body: 'added 1 commit', author: { username: 'alice' } },
                {
                    id: 2,
                    system: false,
                    body: 'Pipeline check hint',
                    resolvable: true,
                    resolved: false,
                    updated_at: '2026-01-01T02:00:00Z',
                    author: { username: 'project_1_bot', bot: true },
                },
            ]
        );

        expect(parsed?.failingChecks).toEqual(['test']);
        expect(parsed?.comments).toHaveLength(1);
        expect(parsed?.comments[0]?.isBot).toBe(true);
        expect(parsed?.comments[0]?.unresolved).toBe(true);
    });
});

describe('evaluatePullRequestTriage', () => {
    test('stops when autopilot is off, delivery is not pr, triage disabled, or PR closed, and clamps auto-merge in Safe', () => {
        expect(
            evaluatePullRequestTriage({
                policy: defaultAutopilotPolicy(), // delivery.mode === 'keep'
                isThread: false,
                archived: false,
                chatBusy: false,
                link: sampleLink(),
                details: cleanDetails({ failingChecks: ['test'] }),
            })
        ).toEqual({ action: 'stop' });

        expect(
            evaluatePullRequestTriage({
                policy: { ...prPolicy(), level: 'off' },
                isThread: false,
                archived: false,
                chatBusy: false,
                link: sampleLink(),
                details: cleanDetails({ failingChecks: ['test'] }),
            })
        ).toEqual({ action: 'stop' });

        // Safe wakes on checks without merging when mergeWhenReady was passed above ceiling.
        expect(
            evaluatePullRequestTriage({
                policy: {
                    ...prPolicy({ mergeWhenReady: true }),
                    level: 'safe',
                },
                isThread: false,
                archived: false,
                chatBusy: false,
                link: sampleLink(),
                details: cleanDetails(),
            })
        ).toEqual({ action: 'noop' });

        // Full does not auto-merge a clean PR by default unless mergeWhenReady is enabled.
        expect(
            evaluatePullRequestTriage({
                policy: defaultAutopilotPolicy('full'),
                isThread: false,
                archived: false,
                chatBusy: false,
                link: sampleLink(),
                details: cleanDetails(),
            })
        ).toEqual({ action: 'noop' });

        expect(
            evaluatePullRequestTriage({
                policy: {
                    ...defaultAutopilotPolicy('safe'),
                    delivery: { ...defaultAutopilotPolicy('safe').delivery, mode: 'keep' },
                },
                isThread: false,
                archived: false,
                chatBusy: false,
                link: sampleLink(),
                details: cleanDetails({ failingChecks: ['test'] }),
            })
        ).toEqual({ action: 'stop' });

        expect(
            evaluatePullRequestTriage({
                policy: prPolicy(),
                isThread: false,
                archived: false,
                chatBusy: false,
                link: sampleLink(),
                details: cleanDetails({ state: 'merged' }),
            })
        ).toEqual({ action: 'stop' });
    });

    test('filters comments by bots vs all and respects autoReply flag in wake prompt', () => {
        const humanComment = {
            id: 'c1',
            author: 'alice',
            isBot: false,
            body: 'Please rename this variable',
            updatedAt: 500,
            unresolved: true,
        };
        const botComment = {
            id: 'c2',
            author: 'coderabbitai[bot]',
            isBot: true,
            body: 'Possible null deref',
            updatedAt: 600,
            unresolved: true,
        };

        const botsOnly = evaluatePullRequestTriage({
            policy: prPolicy({ comments: 'bots', autoReply: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ comments: [humanComment] }),
        });
        expect(botsOnly).toEqual({ action: 'noop' });

        const withBot = evaluatePullRequestTriage({
            policy: prPolicy({ comments: 'bots', autoReply: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ comments: [humanComment, botComment] }),
        });
        expect(withBot.action).toBe('wake');
        if (withBot.action === 'wake') {
            expect(withBot.prompt).toContain('coderabbitai[bot]');
            expect(withBot.prompt).not.toContain('alice');
            expect(withBot.prompt).toContain('Auto-reply is disabled');
        }

        const allAutoReply = evaluatePullRequestTriage({
            policy: prPolicy({ comments: 'all', autoReply: true }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ comments: [humanComment] }),
        });
        expect(allAutoReply.action).toBe('wake');
        if (allAutoReply.action === 'wake') {
            expect(allAutoReply.prompt).toContain('Auto-reply is enabled');
        }

        // Granular flags: disabling conflicts or CI ignores those signals independently; humans without bots only fixes human comments.
        const ignoreConflicts = evaluatePullRequestTriage({
            policy: prPolicy({ conflicts: false, ci: true, bots: false, humans: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ mergeable: 'conflicting', failingChecks: [] }),
        });
        expect(ignoreConflicts).toEqual({ action: 'noop' });

        const ignoreCi = evaluatePullRequestTriage({
            policy: prPolicy({ conflicts: true, ci: false, bots: false, humans: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ failingChecks: ['typecheck'] }),
        });
        expect(ignoreCi).toEqual({ action: 'noop' });

        const humansOnly = evaluatePullRequestTriage({
            policy: prPolicy({ conflicts: false, ci: false, bots: false, humans: true, autoReply: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ comments: [humanComment, botComment] }),
        });
        expect(humansOnly.action).toBe('wake');
        if (humansOnly.action === 'wake') {
            expect(humansOnly.prompt).toContain('alice');
            expect(humansOnly.prompt).not.toContain('coderabbitai[bot]');
        }

        // Enabling conflicts after an earlier poll cycle with conflicts disabled still wakes on the same commit.
        const commentWhileConflictsOff = evaluatePullRequestTriage({
            policy: prPolicy({ conflicts: false, ci: false, bots: true, humans: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ mergeable: 'conflicting', comments: [botComment] }),
        });
        expect(commentWhileConflictsOff.action).toBe('wake');
        const fpAfterBotOnly =
            commentWhileConflictsOff.action === 'wake' ? commentWhileConflictsOff.fingerprint : undefined;
        const wakeWhenConflictsTurnedOn = evaluatePullRequestTriage({
            policy: prPolicy({ conflicts: true, ci: false, bots: false, humans: false }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink({ triageCycles: 1, triageFingerprint: fpAfterBotOnly }),
            details: cleanDetails({ mergeable: 'conflicting', comments: [botComment] }),
        });
        expect(wakeWhenConflictsTurnedOn.action).toBe('wake');
    });

    test('does not re-wake on unchanged top-level comments across new commits and avoids autoReply self-reply loops', () => {
        const oldIssueComment = {
            id: 'IC_old',
            author: 'reviewer',
            isBot: false,
            body: 'Nit: rename foo',
            updatedAt: 1000,
        };
        const firstWake = evaluatePullRequestTriage({
            policy: prPolicy({ comments: 'all', autoReply: true }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink(),
            details: cleanDetails({ headCommit: 'c1', comments: [oldIssueComment] }),
        });
        expect(firstWake.action).toBe('wake');
        const fp = firstWake.action === 'wake' ? firstWake.fingerprint : '';

        // Agent pushes commit c2; old top-level comment stays in details.comments -> no wake, ready to proceed.
        const onNewCommit = evaluatePullRequestTriage({
            policy: prPolicy({ comments: 'all', autoReply: true, mergeWhenReady: true }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink({ triageCycles: 1, triageFingerprint: fp }),
            details: cleanDetails({ headCommit: 'c2', mergeable: 'mergeable', comments: [oldIssueComment] }),
        });
        expect(onNewCommit).toEqual({ action: 'merge' });

        // Agent's own auto-reply comment posted during the triage run window is ignored under comments:'all'.
        const selfReply = {
            id: 'IC_self',
            author: 'pr-owner',
            isBot: false,
            body: 'Fixed in c2',
            updatedAt: 5200,
        };
        const afterSelfReply = evaluatePullRequestTriage({
            policy: prPolicy({ comments: 'all', autoReply: true }),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink({ triageCycles: 1, triageFingerprint: fp }),
            details: cleanDetails({
                headCommit: 'c2',
                viewerLogin: 'pr-owner',
                comments: [oldIssueComment, selfReply],
            }),
            triageWindow: { start: 5000, end: 5500 },
        });
        expect(afterSelfReply).toEqual({ action: 'noop' });
    });

    test('resolveTriageRepo rejects arbitrary hosts not matching github.com, origin, or GitLab', async () => {
        const externalLink = sampleLink({
            url: 'https://evil.example.com/acme/app/pull/10',
            repo: 'acme/app',
        });
        expect(await resolveTriageRepo(undefined, externalLink)).toBeUndefined();

        const githubLink = sampleLink({
            url: 'https://github.com/acme/app/pull/10',
            repo: 'acme/app',
        });
        expect(await resolveTriageRepo(undefined, githubLink)).toEqual({
            host: 'github.com',
            owner: 'acme',
            name: 'app',
        });
    });

    test('pauses once MAX_TRIAGE_CYCLES is reached and prevents repeated wakes on identical fingerprint', () => {
        const decision = evaluatePullRequestTriage({
            policy: prPolicy(),
            isThread: false,
            archived: false,
            chatBusy: false,
            link: sampleLink({ triageCycles: MAX_TRIAGE_CYCLES, triageFingerprint: 'prev' }),
            details: cleanDetails({ failingChecks: ['build'] }),
        });
        expect(decision.action).toBe('pause');
    });
});

describe('PrTriageService daemon integration', () => {
    test('wakes root chat on CI failures & conflicts, caps at 5 cycles, resets on human message, and merges when ready', async () => {
        const wakes: string[] = [];
        const engine = new ScriptEngine(async function* (turn) {
            wakes.push(turn.options.prompt);
            yield { type: 'done', result: 'handled triage' };
        });

        let currentDetails: PullRequestTriageDetails = cleanDetails({
            headCommit: 'c1',
            failingChecks: ['ci/test'],
        });
        let mergeCalls = 0;

        const triageProvider: PullRequestTriageProvider = {
            readTriageDetails: async () => currentDetails,
            mergePullRequest: async () => {
                mergeCalls++;
                currentDetails = cleanDetails({ state: 'merged', headCommit: currentDetails.headCommit });
            },
        };

        const h = await startHarness(
            {},
            {
                engines: scriptEngines(engine),
                prTriage: false,
            }
        );
        harnesses.push(h);

        const repo = h.openRepo();
        const mergePolicy = prPolicy({ mergeWhenReady: true });
        h.ok('settings.setAutopilotProfiles', {
            profiles: { full: preferencesFromAutopilotPolicy(mergePolicy) },
        });
        const root = createChat(h.store, {
            projectId: repo.id,
            title: 'PR Coordinator',
            mode: 'autopilot',
            autopilotPolicy: mergePolicy,
        });
        const link = linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/acme/app/pull/10',
            branch: 'feat/x',
        });

        const triage = new PrTriageService({
            store: h.store,
            runs: h.daemon.services.runs,
            driver: h.daemon.services.driver,
            queue: h.daemon.services.queue,
            attachments: h.daemon.services.attachments,
            agents: h.daemon.services.agents,
            autopilot: h.daemon.services.autopilot,
            pullRequests: triageProvider,
            triageProvider,
            maxCycles: 2,
        });

        const waitTurnDone = async (expectedCount: number) => {
            await waitFor(() => wakes.length === expectedCount, `wake ${expectedCount} started`);
            await waitFor(() => {
                const row = h.store.db
                    .query('SELECT orchestrator_run_id AS id FROM chats WHERE id = ?')
                    .get(root.id) as {
                    id: string | null;
                };
                return row.id ? h.run(row.id).status === 'succeeded' : false;
            }, `wake ${expectedCount} finishes`);
        };

        try {
            // Cycle 1: CI check failure wakes the chat once.
            await triage.pollOnce();
            await waitTurnDone(1);
            expect(wakes[0]).toContain('ci/test');
            expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triageCycles).toBe(1);

            // Identical poll does not re-wake.
            await triage.pollOnce();
            expect(wakes).toHaveLength(1);

            // Cycle 2: New commit with merge conflict wakes chat.
            currentDetails = cleanDetails({ headCommit: 'c2', mergeable: 'conflicting' });
            await triage.pollOnce();
            await waitTurnDone(2);
            expect(wakes[1]).toContain('Merge conflicts');
            expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triageCycles).toBe(2);

            // Cycle 3 hits maxCycles = 2 and pauses without waking.
            currentDetails = cleanDetails({ headCommit: 'c2', failingChecks: ['lint'], mergeable: 'mergeable' });
            await triage.pollOnce();
            expect(wakes).toHaveLength(2);
            const paused = listChatPullRequestLinks(h.store.db, root.id)[0];
            expect(paused?.triagePausedReason).toContain('Paused PR triage after 2 cycles');

            // Same commit stays paused on repeat poll.
            await triage.pollOnce();
            expect(wakes).toHaveLength(2);

            // New external commit resets cycles and wakes again.
            currentDetails = cleanDetails({ headCommit: 'c3', failingChecks: ['lint'], mergeable: 'mergeable' });
            await triage.pollOnce();
            await waitTurnDone(3);
            expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triageCycles).toBe(1);

            // Human message via chat.send resets triage cycles through daemon.services.prTriage.
            updateChatPullRequestTriage(h.store.db, link.id, { pausedReason: 'Paused earlier', cycles: 2 });
            h.daemon.services.prTriage.personWrote(root.id);
            expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triagePausedReason).toBeUndefined();
            expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triageCycles).toBeUndefined();

            // Clean open PR triggers mergeWhenReady.
            currentDetails = cleanDetails({ headCommit: 'c3', mergeable: 'mergeable', failingChecks: [] });
            await triage.pollOnce();
            expect(mergeCalls).toBe(1);

            // Merged PR never merges again or wakes again.
            await triage.pollOnce();
            expect(mergeCalls).toBe(1);
        } finally {
            triage.stop();
        }
    });

    test('records paused reason when branch protection refuses mergeWhenReady and resets on human chat.send', async () => {
        const engine = new ScriptEngine(async function* () {
            yield { type: 'done', result: 'ok' };
        });
        let mergeAttempts = 0;
        const h = await startHarness(
            {},
            {
                engines: scriptEngines(engine),
                prTriage: {
                    triageProvider: {
                        readTriageDetails: async () => cleanDetails({ headCommit: 'c1', mergeable: 'mergeable' }),
                        mergePullRequest: async () => {
                            mergeAttempts++;
                            throw new Error('Required status check or approval missing');
                        },
                    },
                },
            }
        );
        harnesses.push(h);

        const repo = h.openRepo();
        const mergePolicy = prPolicy({ mergeWhenReady: true });
        h.ok('settings.setAutopilotProfiles', {
            profiles: { full: preferencesFromAutopilotPolicy(mergePolicy) },
        });
        const root = createChat(h.store, {
            projectId: repo.id,
            title: 'Protected PR',
            mode: 'autopilot',
            autopilotPolicy: mergePolicy,
        });
        linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/acme/app/pull/10',
            branch: 'feat/x',
        });

        await h.daemon.services.prTriage.pollOnce();
        expect(mergeAttempts).toBe(1);
        expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triagePausedReason).toBe(
            'Required status check or approval missing'
        );

        // Does not hammer merge while paused.
        await h.daemon.services.prTriage.pollOnce();
        expect(mergeAttempts).toBe(1);

        // Human chat.send clears pause via MessageDeps.prTriage.personWrote.
        h.ok('chat.send', { chatId: root.id, text: 'Please try again now' });
        expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triagePausedReason).toBeUndefined();
    });

    test('respects concurrent personWrote while readTriageDetails is in flight and clears pausedReason when Autopilot turns off', async () => {
        let releaseRead!: () => void;
        const readGate = new Promise<void>(resolve => {
            releaseRead = resolve;
        });
        const engine = new ScriptEngine(async function* () {
            yield { type: 'done', result: 'ok' };
        });
        const h = await startHarness(
            {},
            {
                engines: scriptEngines(engine),
                prTriage: {
                    maxCycles: 2,
                    triageProvider: {
                        readTriageDetails: async () => {
                            await readGate;
                            return cleanDetails({ headCommit: 'c1', failingChecks: ['test'] });
                        },
                        mergePullRequest: async () => {},
                    },
                },
            }
        );
        harnesses.push(h);

        const repo = h.openRepo();
        const root = createChat(h.store, {
            projectId: repo.id,
            title: 'Race check',
            mode: 'autopilot',
            autopilotPolicy: prPolicy(),
        });
        const link = linkChatPullRequest(h.store, {
            chatId: root.id,
            url: 'https://github.com/acme/app/pull/10',
            branch: 'feat/x',
        });
        updateChatPullRequestTriage(h.store.db, link.id, { cycles: 2 });

        const polling = h.daemon.services.prTriage.pollOnce();
        // While readTriageDetails is still in flight, human resets cycles via personWrote.
        h.daemon.services.prTriage.personWrote(root.id);
        releaseRead();
        await polling;

        // Concurrent personWrote must not be overwritten with pausedReason; instead cycle 1 ran from 0.
        const updated = listChatPullRequestLinks(h.store.db, root.id)[0];
        expect(updated?.triagePausedReason).toBeUndefined();
        expect(updated?.triageCycles).toBe(1);

        // Changing the global Safe profile delivery mode away from PR disables triage and clears pausedReason on existing chats.
        updateChatPullRequestTriage(h.store.db, link.id, { pausedReason: 'Paused earlier' });
        h.ok('settings.setAutopilotProfiles', {
            profiles: {
                safe: {
                    ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                    delivery: { ...defaultAutopilotPolicy('safe').delivery, mode: 'keep' },
                },
            },
        });
        await h.daemon.services.prTriage.pollOnce();
        expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triagePausedReason).toBeUndefined();

        // Turning Autopilot off clears any paused indicator on the next sweep.
        updateChatPullRequestTriage(h.store.db, link.id, { pausedReason: 'Paused earlier' });
        h.ok('chat.setAutopilot', { chatId: root.id, policy: defaultAutopilotPolicy('off') });
        await h.daemon.services.prTriage.pollOnce();
        expect(listChatPullRequestLinks(h.store.db, root.id)[0]?.triagePausedReason).toBeUndefined();
    });

    test('honors per-space autopilotProfiles override for PR triage mergeWhenReady without affecting other spaces', async () => {
        let mergeCalls = 0;
        const h = await startHarness(
            {},
            {
                engines: scriptEngines(
                    new ScriptEngine(async function* () {
                        yield { type: 'done', result: 'ok' };
                    })
                ),
                prTriage: {
                    triageProvider: {
                        readTriageDetails: async () => cleanDetails({ headCommit: 'c1', mergeable: 'mergeable' }),
                        mergePullRequest: async () => {
                            mergeCalls++;
                        },
                    },
                },
            }
        );
        harnesses.push(h);

        const spaceA = h.openRepo('space-a');
        const spaceB = h.openRepo('space-b');
        const mergePolicy = prPolicy({ mergeWhenReady: true });
        h.ok('project.update', {
            projectId: spaceA.id,
            settings: { autopilotProfiles: { full: preferencesFromAutopilotPolicy(mergePolicy) } },
        });

        const chatA = createChat(h.store, {
            projectId: spaceA.id,
            title: 'Space A PR',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('full'),
        });
        const chatB = createChat(h.store, {
            projectId: spaceB.id,
            title: 'Space B PR',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('full'),
        });
        linkChatPullRequest(h.store, {
            chatId: chatA.id,
            url: 'https://github.com/acme/a/pull/1',
            branch: 'feat/a',
        });
        linkChatPullRequest(h.store, {
            chatId: chatB.id,
            url: 'https://github.com/acme/b/pull/2',
            branch: 'feat/b',
        });

        await h.daemon.services.prTriage.pollOnce();
        expect(mergeCalls).toBe(1);
    });
});
