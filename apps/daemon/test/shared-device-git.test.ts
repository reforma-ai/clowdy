import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_LIVE_OPERATIONS, WORKSPACE_CONTRACT_REVISION } from '@clowdy/protocol';

import { WorkerStore } from '../src/backend/worker/store';
import { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import { listCiRuns } from '../src/db/ciRuns';
import { linkChatPullRequest } from '../src/domain/chatPullRequests';
import { CreatePullRequests } from '../src/git/createPullRequest';
import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, git, waitFor } from './helpers';
import { json, type Mode, type SharedDevice, sharedDevice } from './shared-device-fixture';

import type { TunnelPeer } from '../src/backend/workspace/authorization';
import type { CiSnapshot } from '../src/git/ciRuns';
import type { CiSource } from '../src/runs/ciRuns';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

type Who = 'owner' | 'member';
const CASES: { who: Who; mode: Mode }[] = [
    { who: 'member', mode: 'app' },
    { who: 'member', mode: 'native' },
    { who: 'owner', mode: 'app' },
    { who: 'owner', mode: 'native' },
];

const PR_URL = 'https://github.com/acme/app/pull/7';

/** What is behind the remaining operations: an agent that writes, GitHub that answers. */
function standIns(d: SharedDevice) {
    const { services } = d.h.daemon;
    const called: string[] = [];
    services.commitMessages.generate = async () => {
        called.push('message');
        return { message: 'Say it' } as never;
    };
    services.pullRequestCi.rerun = async () => {
        called.push('pull-request-ci');
        return {} as never;
    };
    services.ciRuns.rerun = async () => {
        called.push('chat-ci');
    };
    services.createPullRequests = new CreatePullRequests(
        { setting: () => true as never, gitTextProviders: () => ['codex'] },
        { signedIn: async () => true },
        { generate: async () => ({ title: 'Change', body: 'What changed' }), stop() {} },
        d.github.tokens,
        { fetch: d.github.fetch }
    );
    return called;
}

describe.each(CASES)('$who, $mode', ({ who, mode }) => {
    test('pushes, fetches, pulls, syncs, updates and merges in the places of their own', async () => {
        const d = await sharedDevice(mode);
        const ask = d.ask[who];
        const own = await d.worktree(d.actors[who], 'own');
        const place = { folderId: d.folderId, workspaceId: own.workspaceId };

        const pushed = await ask(`${d.P}/git/push`, json(place));
        expect(pushed).toMatchObject({ status: 200, body: { state: 'done', action: 'push', published: true } });
        expect(d.remoteTip('own')).toBe(git(own.path, 'rev-parse', 'HEAD'));

        expect(await ask(`${d.P}/git/fetch`, json(place))).toMatchObject({ status: 200, body: { action: 'fetch' } });
        expect(await ask(`${d.P}/git/pull`, json(place))).toMatchObject({ status: 200, body: { pulled: 0 } });
        expect(await ask(`${d.P}/git/update`, json(place))).toMatchObject({ status: 200, body: { action: 'update' } });
        // Nothing to abort is the operation's own answer, not a refusal of the caller.
        expect(await ask(`${d.P}/git/abort`, json(place))).toMatchObject({
            status: 400,
            body: { error: { message: 'No merge to abort' } },
        });

        git(own.path, 'commit', '-q', '--allow-empty', '-m', 'More');
        const synced = await ask(`${d.P}/git/sync`, json({ ...place, branch: 'own' }));
        expect(synced.status).toBe(200);
        expect(synced.body.events.at(-1)).toMatchObject({ type: 'result', result: { state: 'done', pushed: true } });
        expect(d.remoteTip('own')).toBe(git(own.path, 'rev-parse', 'HEAD'));

        // Into `main`, which the folder's own checkout has: a place both can use.
        const selection = { ...place, direction: 'into', current: 'own', branch: 'main' };
        const preview = await ask(`${d.P}/git/merge`, json({ ...selection, action: 'preview' }));
        expect(preview.status).toBe(200);
        const merged = await ask(
            `${d.P}/git/merge`,
            json({
                ...selection,
                action: 'merge',
                autoSync: true,
                sourceCommit: preview.body.sourceCommit,
                targetCommit: preview.body.targetCommit,
            })
        );
        expect(merged).toMatchObject({ status: 200, body: { state: 'done', sync: { state: 'done', pushed: true } } });
        expect(d.remoteTip('main')).toBe(git(d.path, 'rev-parse', 'main'));

        if (mode === 'app') expect(d.server.seen.some(({ authorization }) => authorization !== null)).toBe(true);
        else expect(d.server.seen).toEqual([]);
    }, 30_000);

    test('is refused in another Space, in a place of another person and as the destination of Sync and a merge', async () => {
        const d = await sharedDevice(mode);
        standIns(d);
        const ask = d.ask[who];
        const own = await d.worktree(d.actors[who], 'own');
        const theirs = await d.worktree(who === 'member' ? d.actors.owner : d.actors.member, 'theirs');
        const third = await d.worktree(d.actors.stranger, 'third');
        const tips = () => [theirs, third].map(({ path }) => git(path, 'rev-parse', 'HEAD'));
        const before = tips();

        for (const { workspaceId, branch } of [theirs, third]) {
            const place = { folderId: d.folderId, workspaceId };
            const commit = '0'.repeat(40);
            for (const [action, body] of [
                ...['fetch', 'pull', 'push', 'update', 'abort'].map(each => [each, place] as const),
                ['sync', { ...place, branch }],
                ['merge', { ...place, action: 'preview', direction: 'into', current: branch, branch: 'main' }],
                ['message', { ...place, paths: ['a'] }],
                ['pull-request/create', { ...place, branch, commit, base: { name: 'main', commit } }],
            ] as const)
                expect([action, (await ask(`${d.P}/git/${action}`, json(body))).status]).toEqual([action, 404]);
        }

        const place = { folderId: d.folderId, workspaceId: own.workspaceId };
        for (const { branch, path } of [theirs, third]) {
            const commit = git(path, 'rev-parse', 'HEAD');
            const refusal = `${branch} is checked out in a worktree you can't use`;
            const synced = await ask(`${d.P}/git/sync`, json({ ...place, branch, commit, destination: true }));
            expect(synced.body.events).toMatchObject([{ type: 'error', status: 409, message: refusal }]);
            const selection = { ...place, direction: 'into', current: 'own', branch };
            const target = { ...place, target: branch, commit };
            for (const body of [
                { ...selection, action: 'preview' },
                {
                    ...selection,
                    action: 'merge',
                    autoSync: true,
                    autoUpdateSource: true,
                    recheck: true,
                    sourceCommit: commit,
                    targetCommit: commit,
                },
                { ...target, action: 'push' },
                { ...target, action: 'abort', sourceCommit: commit },
            ]) {
                const refused = await ask(`${d.P}/git/merge`, json(body));
                expect(refused).toMatchObject({ status: 409, body: { error: { message: refusal } } });
                expect(JSON.stringify(refused.body)).not.toContain(path);
            }
        }
        expect(tips()).toEqual(before);
        expect(d.remoteTip('theirs')).toBeUndefined();
        expect(d.remoteTip('third')).toBeUndefined();

        if (who === 'member') {
            // Also what was open to a member before: a folder of a Space they cannot use is not there for them.
            const { folderId } = d.secret;
            for (const [action, body] of [
                ['push', { folderId }],
                ['fetch', { folderId }],
                ['sync', { folderId, branch: 'main' }],
                ['commit', { folderId, paths: ['README.md'], message: 'No' }],
                ['switch', { folderId, branch: 'main' }],
            ] as const)
                expect([action, (await ask(`${d.secret.P}/git/${action}`, json(body))).status]).toEqual([action, 404]);
            expect((await ask(`${d.secret.P}/git/status?folderId=${folderId}`)).status).toBe(404);
            expect((await ask(`${d.secret.P}/files`)).status).toBe(404);
        }
    }, 30_000);
});

test('a member has no checkout that Clowdy does not know, and its owner has', async () => {
    const d = await sharedDevice('native');
    const byHand = join(d.h.config.dataDir, '..', 'by-hand');
    git(d.path, 'worktree', 'add', '-q', '-b', 'by-hand', byHand);
    const commit = git(byHand, 'rev-parse', 'HEAD');
    const body = json({ folderId: d.folderId, branch: 'by-hand', commit, destination: true });
    expect((await d.ask.member(`${d.P}/git/sync`, body)).body.events[0]).toMatchObject({ type: 'error', status: 409 });
    expect((await d.ask.owner(`${d.P}/git/sync`, body)).body.events.at(-1)).toMatchObject({ type: 'result' });
}, 30_000);

test.each(['owner', 'member'] as const)(
    '%s opens a pull request through the App and starts CI again',
    async who => {
        const d = await sharedDevice('app');
        const called = standIns(d);
        const ask = d.ask[who];
        const own = await d.worktree(d.actors[who], 'own');
        const place = { folderId: d.folderId, workspaceId: own.workspaceId };
        const [head, base] = [git(own.path, 'rev-parse', 'HEAD'), git(d.path, 'rev-parse', 'main')];
        await ask(`${d.P}/git/push`, json(place));
        d.github.route('GET', '/repos/acme/app/git/ref/heads/own', { body: { object: { sha: head } } });
        d.github.route('GET', '/repos/acme/app/git/ref/heads/main', { body: { object: { sha: base } } });
        d.github.route('GET', '/repos/acme/app/pulls', { body: [] });
        d.github.route('POST', '/repos/acme/app/pulls', { status: 201, body: { html_url: PR_URL } });

        expect((await ask('pull-request-attribution')).body).toEqual({ enabled: true });
        expect((await ask('git-auto-sync')).status).toBe(200);
        const created = await ask(
            `${d.P}/git/pull-request/create`,
            json({
                ...place,
                branch: 'own',
                commit: head,
                base: { name: 'origin/main', commit: base },
                attribution: true,
            })
        );
        expect(created).toMatchObject({ status: 200, body: { url: PR_URL } });

        expect((await ask(`${d.P}/git/message`, json({ ...place, paths: ['own.txt'] }))).status).toBe(200);
        expect((await ask(`${d.P}/git/pull-request-ci/rerun`, json({ url: PR_URL }))).status).toBe(200);
        expect((await ask(`${d.P}/chats/${own.chatId}/ci/rerun`, json({ id: 'run' }))).status).toBe(200);
        expect(called).toEqual(['message', 'pull-request-ci', 'chat-ci']);

        const theirs = await d.worktree(who === 'member' ? d.actors.owner : d.actors.member, 'theirs');
        expect((await ask(`${d.P}/chats/${theirs.chatId}/ci/rerun`, json({ id: 'run' }))).status).toBe(404);
    },
    30_000
);

test('a member starts CI again only for the repositories of the Space, also in a chat that follows another', async () => {
    const reran: string[] = [];
    const snapshot = (url: string): CiSnapshot => ({
        url,
        title: 'CI',
        state: 'failed',
        jobs: [],
        startedAt: 1,
        runIds: [7],
        failedRunIds: [7],
        commit: `commit of ${url}`,
    });
    const source: CiSource = {
        readRun: async (_place, repo, id) =>
            snapshot(`https://github.com/${repo.owner}/${repo.name}/actions/runs/${id}`),
        readChecks: async (_place, link) => snapshot(link.url),
        readPush: async () => {
            throw new Error('Not asked');
        },
        activeRuns: async () => [],
        rerunFailed: async (_place, repo) => {
            reran.push(repo.name);
        },
        repoOf: async (_place, link) => ({ host: 'github.com', owner: 'acme', name: link.repo!.split('/')[1]! }),
    };
    const d = await sharedDevice('app', { ciRuns: source });
    for (const who of ['member', 'owner'] as const) {
        const own = await d.worktree(d.actors[who], `${who}-work`);
        const follow = async (path: string) => {
            const url = `https://github.com/acme/${path}`;
            await d.h.daemon.services.ciRuns.follow(own.chatId, url);
            return listCiRuns(d.h.store.db, own.chatId).find(({ target }) => target === url)!;
        };
        const again = async ({ id }: { id: string }) =>
            (await d.ask[who](`${d.P}/chats/${own.chatId}/ci/rerun`, json({ id }))).status;
        reran.length = 0;
        const theirs = who === 'member' ? 404 : 200;
        // A pull request's jobs run again for everyone who follows it.
        const pull = who === 'member' ? 4 : 5;
        expect(await again(await follow('app/actions/runs/7'))).toBe(200);
        expect(await again(await follow('private/actions/runs/7'))).toBe(theirs);
        expect(reran).toEqual(who === 'member' ? ['app'] : ['app', 'private']);
        linkChatPullRequest(d.h.store, { chatId: own.chatId, url: 'https://github.com/acme/private/pull/3' });
        linkChatPullRequest(d.h.store, { chatId: own.chatId, url: `https://github.com/acme/app/pull/${pull}` });
        expect(await again(await follow('private/pull/3'))).toBe(theirs);
        expect(await again(await follow(`app/pull/${pull}`))).toBe(200);
    }
}, 30_000);

test('what belongs to the owner of the device stays refused to a member', async () => {
    const d = await sharedDevice('app');
    const place = { folderId: d.folderId };
    const commit = '0'.repeat(40);
    for (const [target, init] of [
        [`${d.P}/git/github-access?folderId=${d.folderId}`, {}],
        [`${d.P}/git/github-access`, json({ ...place, mode: 'native', repository: { owner: 'acme', name: 'app' } })],
        [`${d.P}/git/publish`, json({ ...place, name: 'x', private: true })],
        [`${d.P}/git/branch-delete`, json({ ...place, action: 'delete', branch: 'x', originCommit: commit })],
        ['git/github/account', {}],
        ['git/gitlab/account?host=gitlab.com', {}],
        ['git/clone', json({ url: 'https://github.com/acme/app.git', path: '/tmp/x' })],
        ['git-auto-sync', json({ enabled: true })],
        ['pull-request-attribution', json({ enabled: false })],
    ] as [string, RequestInit][])
        expect([target, (await d.ask.member(target, init)).status]).toEqual([target, 403]);
}, 30_000);

test.each(['native', 'app'] as const)(
    'revoked access stops the next request (%s)',
    async mode => {
        const d = await sharedDevice(mode);
        const own = await d.worktree(d.actors.member, 'own');
        const place = json({ folderId: d.folderId, workspaceId: own.workspaceId });
        expect((await d.ask.member(`${d.P}/git/push`, place)).status).toBe(200);
        const { store, admin } = d.f;

        // The Space first: the device is still theirs to use, the project is not.
        await store.db.write(tx =>
            store.setMembership(tx, admin.principal, d.org.id, d.bob.user.id, {
                role: 'member',
                spaceAccess: 'selected',
                spaceIds: [],
            })
        );
        git(own.path, 'commit', '-q', '--allow-empty', '-m', 'After');
        const pushed = d.remoteTip('own');
        expect((await d.ask.member(`${d.P}/git/push`, place)).status).toBe(404);
        expect((await d.ask.member(`${d.P}/git/sync`, json({ folderId: d.folderId, branch: 'main' }))).status).toBe(
            404
        );

        await store.db.write(tx => store.setMembership(tx, admin.principal, d.org.id, d.bob.user.id, null));
        expect((await d.ask.member(`${d.P}/git/push`, place)).status).toBeGreaterThanOrEqual(400);
        expect(d.remoteTip('own')).toBe(pushed);
    },
    30_000
);

test('a device from before members could push asks for an update, and its owner goes on', async () => {
    const d = await sharedDevice('native');
    const { store, machines, machine, client } = d.f;
    const workers = new WorkerStore(d.h.config.dataDir);
    const workspaceToken = workers.membership(store.backendId)!.token;
    workers.close();
    const tunnel = new BackendDaemonTunnel(store, machines);
    cleanup.push(() => tunnel.stop());
    const sent: { type: string; operation?: string }[] = [];
    const peer = {
        data: { workspaceToken, machineId: machine.id, ready: false },
        send(raw: string | Uint8Array) {
            if (typeof raw === 'string') sent.push(JSON.parse(raw));
            return 1;
        },
        close() {},
    } as unknown as TunnelPeer;
    tunnel.open(peer);
    tunnel.message(
        peer,
        JSON.stringify({
            type: 'ready',
            backendId: store.backendId,
            machineId: machine.id,
            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
            workspaceRevision: WORKSPACE_CONTRACT_REVISION - 1,
        })
    );
    await waitFor(() => peer.data.ready, 'old device ready');
    const push = (token: string) =>
        tunnel.request(
            token,
            machine.id,
            new Request('http://127.0.0.1/', json({ folderId: d.folderId })),
            `${d.P}/git/push`,
            '',
            () => {}
        );
    const refused = await push(d.bob.credential.token);
    expect(refused.status).toBe(501);
    expect(await refused.json()).toMatchObject({ error: { details: { reason: 'unsupported' } } });
    expect(sent.some(({ type }) => type === 'request')).toBe(false);
    void push(client.token).catch(() => {});
    await waitFor(() => sent.some(({ operation }) => operation === 'git-remote'), 'the owner is let through');
}, 30_000);
