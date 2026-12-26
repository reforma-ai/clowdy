import { describe, expect, it } from 'vitest';

import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';
import { TransportError } from './transport';

/** A fetch whose answers the test gives, in the order the requests came. */
function heldFetch() {
    const calls: Array<{ url: string; method: string; answer: (response: Response) => void }> = [];
    const fetchImpl = ((input: RequestInfo | URL, init: RequestInit = {}) =>
        new Promise<Response>(resolve => {
            calls.push({ url: String(input), method: init.method ?? 'GET', answer: resolve });
        })) as typeof fetch;

    return { calls, fetchImpl };
}

const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('reads several views ask for at once', () => {
    it('share one request while it is under way, each view with its own copy, and ask again once it has answered', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });

        const first = transport.getProjectsInfo('prj_a');
        const second = transport.getProjectsInfo('prj_a');
        const other = transport.getProjectsInfo('prj_b');

        await settle();
        expect(calls.map(call => call.url)).toEqual([
            'http://daemon/v1/projects/info?project=prj_a',
            'http://daemon/v1/projects/info?project=prj_b',
        ]);

        calls[0]?.answer(json([{ projectId: 'prj_a', folders: [] }]));
        calls[1]?.answer(json([]));
        const [a, b] = await Promise.all([first, second, other]);

        expect(a).toEqual([{ projectId: 'prj_a', folders: [] }]);
        expect(b).toEqual(a);
        expect(b).not.toBe(a);

        void transport.getProjectsInfo('prj_a');
        await settle();
        expect(calls).toHaveLength(3);
    });

    it('give a view that changes its answer no way into the answer of another', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });
        const emptied = transport.getProjectsInfo('prj_a').then(answer => answer.splice(0));
        const others = [transport.getProjectsInfo('prj_a'), transport.getProjectsInfo('prj_a')];
        await settle();
        calls[0]?.answer(json([{ projectId: 'prj_a', folders: [] }]));

        expect(await emptied).toHaveLength(1);
        const [a, b] = await Promise.all(others);
        expect(a).toEqual([{ projectId: 'prj_a', folders: [] }]);
        expect(b).toEqual(a);
        expect(b).not.toBe(a);
    });

    it('do not join a read that started before a write: what is asked after a change is read after it', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });

        void transport.getProjectWorktrees('prj_a');
        void transport.command({ type: 'workspace.remove' } as never).catch(() => undefined);
        void transport.getProjectWorktrees('prj_a');
        await settle();

        // Writes bypass metadata admission and can overtake the earlier read.
        // The post-write read must still be a separate request.
        expect(calls.map(call => call.method).sort()).toEqual(['GET', 'GET', 'POST']);
    });

    it('shares concurrent git status reads and gives each caller its own answer', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });
        const first = transport.getGitStatus('prj_a', { folderId: 'folder' });
        const second = transport.getGitStatus('prj_a', { folderId: 'folder' });
        await settle();
        expect(calls).toHaveLength(1);
        calls[0]?.answer(json({ repository: false }));
        const [a, b] = await Promise.all([first, second]);
        expect(a).toEqual({ repository: false });
        expect(b).toEqual(a);
        expect(b).not.toBe(a);
    });

    it('reads the current checkout HEAD independently of a pending shared read when given a signal', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });
        const place = { folderId: 'folder' };
        const pending = transport.getGitHead('prj_a', place);
        const fresh = transport.getGitHead('prj_a', place, new AbortController().signal);
        await settle();

        expect(calls).toHaveLength(2);
        calls[0]?.answer(json({ branch: 'main' }));
        calls[1]?.answer(json({ branch: 'dev' }));
        await expect(Promise.all([pending, fresh])).resolves.toEqual([{ branch: 'main' }, { branch: 'dev' }]);
    });

    it('never share a fresh read, which a removal acts on', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });

        void transport.getProjectWorktrees('prj_a', { fresh: true });
        void transport.getProjectWorktrees('prj_a', { fresh: true });
        await settle();

        expect(calls.map(call => call.url)).toEqual([
            'http://daemon/v1/projects/prj_a/worktrees?fresh=1',
            'http://daemon/v1/projects/prj_a/worktrees?fresh=1',
        ]);
    });

    it('fail every view that waited when the daemon refuses, and the next ask asks again', async () => {
        const { calls, fetchImpl } = heldFetch();
        const transport = new TestHttpTransport({ url: 'http://daemon', token: 't', fetch: fetchImpl });

        const first = transport.getProjectSnapshot('prj_a');
        const second = transport.getProjectSnapshot('prj_a');

        await settle();
        calls[0]?.answer(json({ error: { code: 'not_found', message: 'No project' } }, 404));

        await expect(first).rejects.toBeInstanceOf(TransportError);
        await expect(second).rejects.toBeInstanceOf(TransportError);

        void transport.getProjectSnapshot('prj_a').catch(() => undefined);
        await settle();
        expect(calls).toHaveLength(2);
    });
});
