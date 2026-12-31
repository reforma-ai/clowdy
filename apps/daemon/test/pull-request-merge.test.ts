import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { type AutopilotLevel, defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { workerStoreFor } from '../src/backend/client';
import { BackendGitHub } from '../src/backend/github';
import { BackendTasks } from '../src/backend/tasks';
import { listChatPullRequestLinks, updateChatPullRequestTriage } from '../src/db/chatPullRequests';
import { linkChatPullRequest, unlinkChatPullRequest } from '../src/domain/chatPullRequests';
import { createChat, setChatAutopilot } from '../src/domain/chats';
import { GitHubApi } from '../src/github/api';
import { PrTriageService } from '../src/runs/prTriage';
import { PullRequestMerge } from '../src/runs/pullRequestMerge';
import { closeFixtures, fixture as workspaceFixture } from './backend-workspace-fixture';
import { FakeGitHub } from './githubFake';
import { cleanTempDirs, git, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { AutopilotPolicy, GitChecks } from '@clowdy/protocol';
import type { PullRequestTriageDetails } from '../src/git/pullRequestTriage';

const URL_10 = 'https://github.com/acme/app/pull/10';
const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const MERGED = 'c'.repeat(40);
const TOKEN = 'worker-secret';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    await closeFixtures();
});
afterAll(cleanTempDirs);

const policy = (level: AutopilotLevel = 'full', mergeWhenReady = true): AutopilotPolicy => ({
    ...defaultAutopilotPolicy(level),
    delivery: {
        mode: 'pr',
        triage: { enabled: true, comments: 'bots', autoReply: false, mergeWhenReady },
    },
});

interface Asked {
    method: string;
    path: string;
    headers: Headers;
    body: unknown;
}

async function fixture(
    options: { app?: boolean; grant?: string[]; mapped?: boolean; url?: string; teamOnly?: boolean } = {}
) {
    const wakes: string[] = [];
    const h = await startHarness(
        {},
        {
            engines: scriptEngines(
                new ScriptEngine(async function* (turn) {
                    wakes.push(turn.options.prompt);
                    yield { type: 'done', result: 'ok' };
                })
            ),
            prTriage: false,
        }
    );
    cleanup.push(() => h.stop());
    const project = h.openRepo();
    const root = project.path;
    git(root, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
    const { services } = h.daemon;
    if (options.app) services.githubModes.write('acme', 'app', 'app');

    const asked: Asked[] = [];
    const answers = {
        grants: undefined as Response | undefined,
        merge: () => Response.json({ sha: MERGED }),
        beforeMerge: () => {},
        beforeRead: () => {},
        readiness: () => new Response(null, { status: 404 }),
    };
    if (options.grant) {
        const operations = options.grant;
        const server = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            async fetch(request) {
                const { pathname } = new URL(request.url);
                if (!pathname.startsWith('/v1/spaces/space/')) return new Response(null, { status: 404 });
                const path = pathname.slice('/v1/spaces/space'.length);
                const text = await request.text();
                asked.push({
                    method: request.method,
                    path,
                    headers: request.headers,
                    body: text ? JSON.parse(text) : undefined,
                });
                if (path === '/github')
                    return (
                        answers.grants?.clone() ??
                        Response.json([
                            {
                                spaceId: 'space',
                                repository: 'acme/app',
                                installationId: 11,
                                repositoryId: 22,
                                operations,
                                revision: 1,
                            },
                        ])
                    );
                if (path.startsWith('/machine-chats/')) {
                    answers.beforeMerge();
                    return Response.json({});
                }
                if (path === '/github/merge') return answers.merge();
                if (path === '/github/merge-readiness') return answers.readiness();
                return new Response(null, { status: 404 });
            },
        });
        cleanup.push(() => server.stop(true));
        const worker = workerStoreFor(h.config.dataDir);
        worker.saveMembership({
            backendId: 'backend',
            machineId: 'machine',
            url: `http://127.0.0.1:${server.port}`,
            token: TOKEN,
            ca: null,
        });
        worker.link(project.id, 'backend', 'space');
        if (options.mapped !== false) worker.mapFolder('backend', 'space', 'folder', root);
    }

    const chat = createChat(h.store, { projectId: project.id, title: 'Ship', mode: 'autopilot' });
    /** Merge when ready is a preference of the Full level. */
    const setMerge = (on: boolean) =>
        h.ok('settings.setAutopilotProfiles', {
            profiles: { full: preferencesFromAutopilotPolicy(policy('full', on)) },
        });
    setMerge(true);
    setChatAutopilot(h.store, chat.id, policy());
    const url = options.url ?? URL_10;
    linkChatPullRequest(h.store, { chatId: chat.id, url });

    const state = {
        details: {
            url,
            number: 10,
            state: 'open',
            base: 'main',
            head: 'feat/x',
            headCommit: HEAD,
            mergeable: 'mergeable',
            mergeStateStatus: 'CLEAN',
            comments: [],
        } as PullRequestTriageDetails,
        checks: 'passed' as 'passed' | 'failed' | 'running',
    };
    const accountMerges: unknown[] = [];
    const triage = new PrTriageService({
        ...services,
        dataDir: h.config.dataDir,
        pullRequests: {
            readTriageDetails: async () => {
                answers.beforeRead();
                return options.teamOnly ? undefined : state.details;
            },
        },
        pullRequestCi: {
            read: async (_place, link) => ({
                at: Date.now(),
                snapshot: {
                    title: '#10',
                    url: link.url,
                    state: state.checks,
                    startedAt: 1,
                    jobs: [{ id: '1', name: 'test', state: state.checks, steps: [] }],
                    commit: state.details.headCommit,
                    runIds: [],
                    failedRunIds: [],
                },
            }),
        },
        merge: new PullRequestMerge({
            store: h.store,
            dataDir: h.config.dataDir,
            modes: services.githubModes,
            api: new GitHubApi({ tokens: new FakeGitHub().tokens }),
            mergeWithAccount: async (_api, repo, input) => {
                accountMerges.push({ repo: `${repo.owner}/${repo.name}`, ...input });
                return { sha: MERGED };
            },
        }),
    });
    /** One sweep that wakes the chat for the merge, and the end of the turn. */
    const wake = async () => {
        const before = wakes.length;
        await triage.pollOnce();
        await waitFor(() => wakes.length === before + 1, 'the chat is woken');
        const runId = h.store.db.query('SELECT orchestrator_run_id AS id FROM chats WHERE id = ?').get(chat.id) as {
            id: string;
        };
        await waitFor(() => h.run(runId.id).status === 'succeeded', 'the turn ends');
        return wakes.at(-1)!;
    };
    const merge = (sha = HEAD, chatId = chat.id) =>
        triage.mergeReady({ id: 'run_1', chatId }, { url, sha, method: 'squash' });
    const posts = () => asked.filter(({ path }) => path === '/github/merge');

    return { h, setMerge, chat, project, url, state, triage, wakes, wake, merge, asked, answers, posts, accountMerges };
}

const COMMAND = `clowdy git pr-merge ${URL_10} --sha ${HEAD} --method merge`;

test('a Team-only ready wake reaches the real collaboration backend and merges the checked head', async () => {
    const wakes: string[] = [];
    const permissions: unknown[] = [];
    const writes: unknown[] = [];
    const pullRequest = {
        number: 10,
        url: URL_10,
        state: 'OPEN',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feat/x',
        headRefOid: HEAD,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        comments: { nodes: [] },
        reviewThreads: { nodes: [] },
        commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] },
    };
    const f = await workspaceFixture(
        {
            engines: scriptEngines(
                new ScriptEngine(async function* (turn) {
                    wakes.push(turn.options.prompt);
                    yield { type: 'done', result: 'ok' };
                })
            ),
            prTriage: false,
        },
        {
            githubIssuer: {
                withToken: async (request, use) => {
                    permissions.push(request.permissions);
                    expect(request.repository).toBe('acme/app');
                    return use(TOKEN);
                },
            },
            githubFetch: (async (url, init) => {
                expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
                const endpoint = new URL(String(url));
                if (endpoint.pathname === '/graphql' && init?.method === 'POST')
                    return Response.json({ data: { repository: { pullRequest } } });
                expect(endpoint.pathname).toBe('/repos/acme/app/pulls/10/merge');
                expect(init?.method).toBe('PUT');
                writes.push(JSON.parse(String(init?.body)));
                return Response.json({ merged: true, sha: MERGED });
            }) as typeof fetch,
        }
    );
    const project = f.h.openRepo();
    const address = 'https://github.com/acme/app.git';
    git(project.path, 'remote', 'add', 'origin', address);
    const github = new BackendGitHub(f.store);
    const tasks = new BackendTasks(f.store, f.machines);
    const folder = await f.store.db.write(async tx => {
        await github.bindInstallation(tx, f.admin.principal, 11, f.team.id);
        await github.put(tx, f.client.principal, f.space.id, {
            repository: 'acme/app',
            installationId: 11,
            repositoryId: 22,
            operations: ['merge_pull_request'],
            revision: 0,
        });
        return tasks.createFolder(tx, f.client.principal, f.space.id, { name: 'App', gitUrl: address });
    });
    const worker = workerStoreFor(f.h.config.dataDir);
    worker.link(project.id, f.backendId, f.space.id);
    worker.mapFolder(f.backendId, f.space.id, folder.id, project.path);
    const chat = createChat(f.h.store, { projectId: project.id, title: 'Ship', mode: 'autopilot' });
    f.h.ok('settings.setAutopilotProfiles', { profiles: { full: preferencesFromAutopilotPolicy(policy()) } });
    setChatAutopilot(f.h.store, chat.id, policy());
    linkChatPullRequest(f.h.store, { chatId: chat.id, url: URL_10 });

    const triage = new PrTriageService({
        ...f.h.daemon.services,
        dataDir: f.h.config.dataDir,
        pullRequests: { readTriageDetails: async () => undefined },
        merge: new PullRequestMerge({
            store: f.h.store,
            dataDir: f.h.config.dataDir,
            modes: f.h.daemon.services.githubModes,
            api: new GitHubApi({ tokens: new FakeGitHub().tokens }),
            mergeWithAccount: async () => {
                throw new Error('The Team route must use the installation');
            },
        }),
    });
    await triage.pollOnce();
    await waitFor(() => wakes.some(prompt => prompt.includes(COMMAND)), 'the Team-only merge wake');
    expect(
        await triage.mergeReady({ id: 'run_1', chatId: chat.id }, { url: URL_10, sha: HEAD, method: 'merge' })
    ).toEqual({
        url: URL_10,
        sha: MERGED,
    });
    expect(permissions).toEqual([
        { contents: 'read', pull_requests: 'read', checks: 'read', actions: 'read' },
        { contents: 'read', pull_requests: 'read', checks: 'read', actions: 'read' },
        { contents: 'write' },
    ]);
    expect(writes).toEqual([{ sha: HEAD, merge_method: 'merge' }]);
});

describe('whose access merges a ready pull request', () => {
    test('the App of the Team, for a granted repository, with the chat registered and the commit pinned', async () => {
        const f = await fixture({ grant: ['merge_pull_request'], app: true });
        const prompt = await f.wake();
        expect(prompt).toContain(COMMAND);
        expect(prompt).not.toContain('gh pr merge https');
        expect(prompt).not.toContain(TOKEN);

        f.asked.length = 0;
        expect(await f.merge()).toEqual({ url: URL_10, sha: MERGED });
        expect(f.asked.map(({ method, path }) => `${method} ${path}`)).toEqual([
            'GET /github',
            `PUT /machine-chats/${f.chat.id}`,
            'POST /github/merge',
        ]);
        expect(f.asked[1]!.body).toEqual({ projectId: f.project.id, runStatus: 'running' });
        const post = f.asked[2]!;
        expect(post.body).toEqual({
            chatId: f.chat.id,
            folderId: 'folder',
            repository: 'acme/app',
            number: 10,
            sha: HEAD,
            method: 'squash',
            grant: { installationId: 11, repositoryId: 22, revision: 1 },
        });
        expect(post.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
        expect(post.headers.get('x-clowdy-chat')).toBe(f.chat.id);
        expect(f.accountMerges).toEqual([]);
    });

    test('the connected account, for a repository in App mode without a Team grant', async () => {
        const f = await fixture({ app: true });
        expect(await f.wake()).toContain(COMMAND);
        expect(await f.merge()).toEqual({ url: URL_10, sha: MERGED });
        expect(f.accountMerges).toEqual([{ repo: 'acme/app', number: 10, sha: HEAD, method: 'squash' }]);
    });

    test('reads readiness and merges on a device with only Team GitHub access', async () => {
        const f = await fixture({ grant: ['merge_pull_request'], teamOnly: true });
        const checks = { state: 'passing', passing: 1, failing: 0, pending: 0, skipped: 0 };
        f.answers.readiness = () => Response.json({ details: f.state.details, checks });
        expect(await f.wake()).toContain(COMMAND);
        expect(await f.merge()).toEqual({ url: URL_10, sha: MERGED });
        expect(f.asked.filter(({ path }) => path === '/github/merge-readiness')).toHaveLength(2);
        expect(f.accountMerges).toEqual([]);
    });

    test('a shared chat cannot merge with the connected account of the device', async () => {
        const f = await fixture({ app: true, grant: [] });
        f.answers.grants = Response.json([]);
        await f.wake();
        f.h.store.db
            .query('UPDATE chats SET owner_backend_id = ?, owner_user_id = ? WHERE id = ?')
            .run('backend', 'member', f.chat.id);

        await expect(f.merge()).rejects.toMatchObject({ code: 'unauthorized' });
        expect(f.accountMerges).toEqual([]);
        expect(f.posts()).toEqual([]);
    });

    test('a removed Team grant cannot fall back to the connected account', async () => {
        const f = await fixture({ app: true, grant: ['merge_pull_request'] });
        await f.wake();
        f.answers.grants = Response.json([]);

        await expect(f.merge()).rejects.toThrow('GitHub access for this pull request changed');
        expect(f.accountMerges).toEqual([]);
        expect(f.posts()).toEqual([]);
    });

    test('turning on merging mid-read waits for GitHub access to be resolved', async () => {
        const f = await fixture({ grant: ['merge_pull_request'] });
        await f.wake();
        f.setMerge(false);
        f.state.details.headCommit = NEXT;
        f.answers.beforeRead = () => f.setMerge(true);

        await f.triage.pollOnce();
        expect(f.wakes).toHaveLength(1);
        f.answers.beforeRead = () => {};
        expect(await f.wake()).toContain(`clowdy git pr-merge ${URL_10} --sha ${NEXT}`);
    });

    test('blocks a new destination or unresolved review thread on the same head', async () => {
        const f = await fixture({ app: true });
        await f.wake();
        f.state.details.base = 'other';
        await expect(f.merge()).rejects.toThrow('target branch changed');

        f.state.details.base = 'main';
        f.state.details.comments = [
            {
                id: 'comment',
                author: 'review[bot]',
                isBot: true,
                body: 'Hold the merge',
                updatedAt: 1,
                unresolved: true,
            },
        ];
        await expect(f.merge()).rejects.toThrow('pull request is not ready');
        expect(f.accountMerges).toEqual([]);
    });

    test('the own program of the agent everywhere else', async () => {
        for (const [url, command] of [
            [URL_10, `gh pr merge ${URL_10} --merge --match-head-commit ${HEAD}`],
            ['https://github.acme.com/acme/app/pull/10', 'gh pr merge https://github.acme.com/acme/app/pull/10'],
            ['https://gitlab.com/acme/app/-/merge_requests/10', 'glab mr merge 10 --auto-merge=false --yes'],
        ] as const) {
            const f = await fixture({ url, app: url !== URL_10 });
            const prompt = await f.wake();
            expect(prompt).toContain(command);
            expect(prompt).not.toContain('clowdy git pr-merge');
            await expect(f.merge()).rejects.toMatchObject({ code: 'conflict' });
            expect(f.accountMerges).toEqual([]);
        }
    });
});

describe('a Team grant is never gone around', () => {
    test('without the permission to merge, without a mapped folder and on a refusal', async () => {
        const denied = await fixture({ grant: ['push'], app: true });
        await denied.wake();
        await expect(denied.merge()).rejects.toThrow('does not allow merging');
        expect(denied.posts()).toEqual([]);

        const unmapped = await fixture({ grant: ['merge_pull_request'], app: true, mapped: false });
        await unmapped.wake();
        await expect(unmapped.merge()).rejects.toThrow('not a folder of the Space');
        expect(unmapped.posts()).toEqual([]);

        const refused = await fixture({ grant: ['merge_pull_request'], app: true });
        await refused.wake();
        refused.answers.merge = () => Response.json({ error: 'forbidden' }, { status: 403 });
        await expect(refused.merge()).rejects.toMatchObject({ code: 'unauthorized' });
        expect(refused.posts()).toHaveLength(1);

        for (const f of [denied, unmapped, refused]) expect(f.accountMerges).toEqual([]);
    });

    test('nor while the grants cannot be read: the wake waits and a merge stops', async () => {
        const f = await fixture({ grant: ['merge_pull_request'], app: true });
        await f.wake();
        f.answers.grants = Response.json({ error: 'internal' }, { status: 500 });
        await expect(f.merge()).rejects.toMatchObject({ code: 'unavailable' });
        expect(f.accountMerges).toEqual([]);

        f.state.details = { ...f.state.details, headCommit: NEXT };
        await f.triage.pollOnce();
        expect(f.wakes).toHaveLength(1);
        f.answers.grants = undefined;
        expect(await f.wake()).toContain(`--sha ${NEXT}`);
    });
});

describe('a merge is refused before anything is changed', () => {
    test('when the policy, the link, the chat or the commit is not the one of the wake', async () => {
        const f = await fixture({ app: true });
        await expect(f.merge()).rejects.toThrow('has not said that this commit is ready');
        await f.wake();
        await expect(f.merge(NEXT)).rejects.toThrow('has not said that this commit is ready');

        for (const other of [policy('safe'), policy('off')]) {
            setChatAutopilot(f.h.store, f.chat.id, other);
            await expect(f.merge()).rejects.toThrow('Merge when ready is off');
        }
        setChatAutopilot(f.h.store, f.chat.id, policy());
        f.setMerge(false);
        await expect(f.merge()).rejects.toThrow('Merge when ready is off');
        f.setMerge(true);

        const thread = createChat(f.h.store, {
            projectId: f.project.id,
            title: 'Thread',
            mode: 'autopilot',
            parentChatId: f.chat.id,
        });
        await expect(f.merge(HEAD, thread.id)).rejects.toThrow('Only the top-level chat');

        const link = listChatPullRequestLinks(f.h.store.db, f.chat.id)[0]!;
        updateChatPullRequestTriage(f.h.store.db, link.id, { pausedReason: 'Paused' });
        await expect(f.merge()).rejects.toThrow('has not said that this commit is ready');
        updateChatPullRequestTriage(f.h.store.db, link.id, { pausedReason: null });

        unlinkChatPullRequest(f.h.store, f.chat.id, URL_10);
        await expect(f.merge()).rejects.toThrow('not linked');
        expect(f.accountMerges).toEqual([]);
    });

    test('when the pull request itself changed since', async () => {
        const f = await fixture({ app: true });
        await f.wake();
        const ready = f.state.details;
        for (const change of [
            { headCommit: NEXT },
            { url: 'https://github.com/acme/other/pull/10' },
            { state: 'closed' },
            { mergeable: 'conflicting' },
            { mergeStateStatus: 'BLOCKED' },
            { reviewDecision: 'changes_requested' },
        ] as Partial<PullRequestTriageDetails>[]) {
            f.state.details = { ...ready, ...change };
            await expect(f.merge()).rejects.toMatchObject({ code: 'conflict' });
        }
        f.state.details = ready;
        for (const checks of ['failed', 'running'] as const) {
            f.state.checks = checks;
            await expect(f.merge()).rejects.toThrow('not ready to merge');
        }
        expect(f.accountMerges).toEqual([]);
    });

    test('when the user turns it off while the merge is prepared', async () => {
        const f = await fixture({ grant: ['merge_pull_request'] });
        await f.wake();
        f.answers.beforeMerge = () => f.setMerge(false);
        await expect(f.merge()).rejects.toThrow('Merge when ready is off');
        expect(f.posts()).toEqual([]);
    });
});
