import { describe, expect, it } from 'vitest';

import { FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';
import { TestHttpTransport } from './testing';

describe('path resolution', () => {
    it('sends the written path and place to the configured daemon with authentication', async () => {
        let request: { url: string; authorization: string | null } | undefined;
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            request = { url: String(input), authorization: new Headers(init?.headers).get('authorization') };
            return new Response(JSON.stringify({ path: '/remote/a b', kind: 'file', relative: null }));
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 'secret', fetch: fetchImpl });

        expect(await transport.resolvePath('prj 1', { folderId: 'fld 1', workspaceId: 'wks 1' }, '../a b')).toEqual({
            path: '/remote/a b',
            kind: 'file',
            relative: null,
        });
        expect(request).toEqual({
            url: 'http://127.0.0.1:4310/v1/projects/prj%201/path/resolve?folderId=fld+1&workspaceId=wks+1&path=..%2Fa+b',
            authorization: 'Bearer secret',
        });
    });

    it('cancels an in-flight path resolution', async () => {
        const controller = new AbortController();
        const transport = new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 't',
            fetch: ((_input, init) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                })) as typeof fetch,
        });
        const pending = transport.resolvePath('prj', { folderId: 'fld' }, 'a', controller.signal);
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('keeps transport failure distinct from a missing path', async () => {
        const transport = new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 't',
            fetch: (async () => new Response('', { status: 503 })) as typeof fetch,
        });

        await expect(transport.resolvePath('prj', { folderId: 'fld' }, 'a')).rejects.toMatchObject({ status: 503 });
    });

    it('resolves a home path in the fixture tree and distinguishes missing files', async () => {
        const transport = new FixtureTransport();
        const place = { folderId: 'fld_car_rental' };

        expect(await transport.resolvePath(FIXTURE_PROJECT_ID, place, '~/car-rental/src/booking/price.ts')).toEqual({
            path: '/Users/dev/car-rental/src/booking/price.ts',
            kind: 'file',
            relative: 'src/booking/price.ts',
        });
        expect(await transport.resolvePath(FIXTURE_PROJECT_ID, place, 'missing.ts')).toEqual({
            path: '/Users/dev/car-rental/missing.ts',
            kind: null,
            relative: null,
        });
    });
});

describe('HttpTransport.getProjectFiles', () => {
    it("asks for the project's files with the words typed and the limit, when there is one", async () => {
        const urls: string[] = [];
        const fetchImpl = (async (input: RequestInfo | URL) => {
            urls.push(String(input));

            return new Response(JSON.stringify([{ folderId: 'fld_1', path: 'src/a b.ts' }]), { status: 200 });
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl });

        expect(await transport.getProjectFiles('prj 1', 'a b&c', 20)).toEqual([
            { folderId: 'fld_1', path: 'src/a b.ts' },
        ]);
        await transport.getProjectFiles('prj 1', '');

        expect(urls).toEqual([
            'http://127.0.0.1:4310/v1/projects/prj%201/files?query=a+b%26c&limit=20',
            'http://127.0.0.1:4310/v1/projects/prj%201/files?query=',
        ]);
    });

    it("names the worktree when the files are those of a chat's worktree, and the documents and the file system of it", async () => {
        const urls: string[] = [];
        const fetchImpl = (async (input: RequestInfo | URL) => {
            urls.push(String(input));

            return new Response('[]', { status: 200 });
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl });

        await transport.getProjectFiles('prj 1', 'a', 20, 'wks 1');
        await transport.getProjectFiles('prj 1', 'a', undefined, 'wks_1');
        await transport.getDocsTree('prj 1', 'wks 1');
        await transport.getDocsTree('prj 1');
        await transport.fileSystem('prj 1', 'fld_1', 'wks_1').list('src');

        expect(urls).toEqual([
            'http://127.0.0.1:4310/v1/projects/prj%201/files?query=a&limit=20&workspaceId=wks+1',
            'http://127.0.0.1:4310/v1/projects/prj%201/files?query=a&workspaceId=wks_1',
            'http://127.0.0.1:4310/v1/projects/prj%201/docs?workspaceId=wks+1',
            'http://127.0.0.1:4310/v1/projects/prj%201/docs',
            'http://127.0.0.1:4310/v1/projects/prj%201/fs/list?folderId=fld_1&workspaceId=wks_1&path=src',
        ]);
    });
});

describe('FixtureTransport.getProjectFiles', () => {
    it('lists the files that hold every word, up to the limit, and none for a project without files', async () => {
        const transport = new FixtureTransport();

        expect(await transport.getProjectFiles(FIXTURE_PROJECT_ID, 'price booking')).toEqual([
            { folderId: 'fld_car_rental', path: 'src/booking/price.ts' },
            { folderId: 'fld_car_rental', path: 'src/booking/price.test.ts' },
        ]);
        expect(await transport.getProjectFiles(FIXTURE_PROJECT_ID, '', 3)).toHaveLength(3);
        expect(await transport.getProjectFiles(FIXTURE_EMPTY_PROJECT_ID, '')).toEqual([]);
    });

    it("lists the files of every folder of the project, the folder's name counting as part of the path", async () => {
        const transport = new FixtureTransport();

        await transport.command({
            type: 'project.update',
            projectId: FIXTURE_PROJECT_ID,
            folders: [{ id: 'fld_car_rental' }, { path: '/Users/dev/car-rental-api' }],
        });

        const found = await transport.getProjectFiles(FIXTURE_PROJECT_ID, 'price');

        expect(found.map(file => file.path)).toEqual([
            'src/booking/price.ts',
            'src/booking/price.test.ts',
            'src/booking/price.ts',
        ]);
        expect(found[2]!.folderId).not.toBe('fld_car_rental');
        expect((await transport.getProjectFiles(FIXTURE_PROJECT_ID, 'api limits')).map(file => file.path)).toEqual([
            'src/limits.ts',
            '.clowdy/docs/decisions/rate-limits.md',
        ]);
    });
});
