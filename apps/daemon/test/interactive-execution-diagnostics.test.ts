import { expect, test } from 'bun:test';
import { isSlowRead } from '@clowdy/protocol';

import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import { InteractiveSession, SlowReadGate } from '../src/http/interactive-session';

import type {
    GitChanges,
    GitHubRepositoryAccess,
    GitRemoteResult,
    GitStatus,
    RootSnapshot,
    StreamItem,
} from '@clowdy/protocol';
import type { CommunicationStatus } from '../../../packages/app/src/daemon/transport';
import type { InteractiveHost } from '../src/http/interactive-session';

function controlledServer(host: Pick<InteractiveHost, 'dispatch' | 'limits' | 'slow'>) {
    return Bun.serve<{ session: InteractiveSession }>({
        port: 0,
        fetch(request, server) {
            if (new URL(request.url).pathname === '/health') return Response.json({ ok: true });
            if (server.upgrade(request, { data: {} as { session: InteractiveSession } })) return;
            return new Response(null, { status: 404 });
        },
        websocket: {
            open(ws) {
                ws.data.session = new InteractiveSession(
                    {
                        send: text => ws.send(text),
                        bufferedAmount: () => 0,
                        close: (code, reason) => ws.close(code, reason),
                    },
                    {
                        protocol: 2,
                        admit: () => ['control', 'interactive', 'background'],
                        ...host,
                    }
                );
                ws.data.session.open();
            },
            message: (ws, message) => ws.data.session.message(message),
            close: ws => ws.data.session.closedBySocket(),
        },
    });
}

const snapshotFixture: RootSnapshot = { cursor: 1, projects: [] };
const itemsFixture: StreamItem[] = [];
const pushFixture: GitRemoteResult = { state: 'done', action: 'push' };
const accessFixture: GitHubRepositoryAccess = {
    state: 'granted',
    mode: 'app',
    owner: 'fixture-owner',
    name: 'fixture-repository',
    installUrl: 'https://github.com/apps/clowdy/installations/new',
};
const changesFixture: GitChanges = {
    isRepository: true,
    scope: 'all',
    files: [],
    fileCount: 0,
    additions: 0,
    deletions: 0,
    statsComplete: true,
};
const statusFixture: GitStatus = {
    isRepository: true,
    head: { kind: 'branch', name: 'fixture', commit: '0000000000000000000000000000000000000000' },
    origin: true,
    entries: [],
    base: { state: 'no_base' },
};

// A controlled route delay isolates execution from network delay, without Git credentials or user data
test('a held Git route is executing while other foreground requests remain responsive', async () => {
    let finish!: () => void;
    const held = new Promise<void>(resolve => {
        finish = resolve;
    });
    let writes = 0;
    const server = controlledServer({
        dispatch: async request => {
            if (request.method === 'POST') {
                writes++;
                await held;
                return Response.json(pushFixture);
            }
            if (new URL(request.url).pathname.endsWith('/items')) return Response.json(itemsFixture);
            return Response.json(snapshotFixture);
        },
    });
    const transport = new HttpTransport({ url: `http://127.0.0.1:${server.port}`, token: 'fixture' });
    const statuses: CommunicationStatus[] = [];
    transport.subscribeCommunication(status => statuses.push(status));
    const started = performance.now();
    const operation = transport.pushGit('prj_fixture', { folderId: 'fld_fixture' });
    try {
        await Bun.sleep(10_500);
        const snapshotStarted = performance.now();
        // The snapshot request uses the same foreground socket as the held mutation
        const snapshot = await transport.getRootSnapshot();
        const snapshotMs = performance.now() - snapshotStarted;
        expect(snapshot).toEqual(snapshotFixture);
        const chatStarted = performance.now();
        expect(await transport.getItems({ chatId: 'cht_fixture' })).toEqual(itemsFixture);
        const chatMs = performance.now() - chatStarted;
        const healthStarted = performance.now();
        expect(await (await fetch(`http://127.0.0.1:${server.port}/health`)).json()).toEqual({ ok: true });
        const healthMs = performance.now() - healthStarted;
        expect(chatMs).toBeLessThan(1000);
        expect(healthMs).toBeLessThan(1000);
        expect(snapshotMs).toBeLessThan(1000);
        expect(statuses.flatMap(status => status.requests)).toEqual([]);
        finish();
        expect(await operation).toEqual(pushFixture);
        expect(writes).toBe(1);
        console.log(
            JSON.stringify({
                heldMs: Math.round(performance.now() - started),
                snapshotMs: Math.round(snapshotMs),
                chatMs: Math.round(chatMs),
                healthMs: Math.round(healthMs),
                slowWarnings: statuses.flatMap(status => status.requests).length,
                writes,
            })
        );
    } finally {
        finish();
        transport.close();
        server.stop(true);
    }
}, 20_000);

test('a full metadata lane cannot delay source control, and a full provider lane cannot delay local Git', async () => {
    const metadata = Promise.withResolvers<void>();
    const metadataEntered = Promise.withResolvers<void>();
    const provider = Promise.withResolvers<void>();
    const providerEntered = Promise.withResolvers<void>();
    const server = controlledServer({
        limits: { maxBackground: 1, maxSlow: 1 },
        slow: { is: isSlowRead, gate: new SlowReadGate(1) },
        dispatch: async request => {
            const path = new URL(request.url).pathname;
            if (path === '/v1/projects/info') {
                metadataEntered.resolve();
                await metadata.promise;
                return Response.json([]);
            }
            if (path.endsWith('/git/pull-request')) {
                providerEntered.resolve();
                await provider.promise;
                return Response.json({ isRepository: false });
            }
            if (path.endsWith('/git/github-access')) return Response.json(accessFixture);
            if (path.endsWith('/git/changes')) return Response.json(changesFixture);
            if (path.endsWith('/git/status')) return Response.json(statusFixture);
            return Response.json(snapshotFixture);
        },
    });
    const transport = new HttpTransport({ url: `http://127.0.0.1:${server.port}`, token: 'fixture' });
    const place = { folderId: 'fld_fixture', workspaceId: 'wks_fixture' };
    const pending: Promise<unknown>[] = [];
    const promptly = <T>(read: Promise<T>) => {
        pending.push(read);
        return Promise.race([read, Bun.sleep(2000).then(() => 'timed out')]);
    };
    try {
        pending.push(transport.getProjectsInfo());
        expect(await promptly(metadataEntered.promise)).toBeUndefined();
        expect(await promptly(transport.getGitHubRepositoryAccess('prj_fixture', place))).toEqual(accessFixture);

        pending.push(transport.getGitPullRequest('prj_fixture', place));
        expect(await promptly(providerEntered.promise)).toBeUndefined();
        const answers = await promptly(
            Promise.all([
                transport.getGitChanges('prj_fixture', place, 'all'),
                transport.getGitStatus('prj_fixture', place),
                transport.getRootSnapshot(),
            ])
        );
        expect(answers).toEqual([changesFixture, statusFixture, snapshotFixture]);
    } finally {
        metadata.resolve();
        provider.resolve();
        const settled = Promise.allSettled(pending);
        transport.close();
        server.stop(true);
        await settled;
    }
}, 10_000);
