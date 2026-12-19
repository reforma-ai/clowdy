import { describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';
import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';
import { TransportError } from './transport';

const URL_BASE = 'http://127.0.0.1:4310';

describe('HttpTransport attachments', () => {
    it('uses an authenticated pin to upload a marked screenshot', async () => {
        const fetchImpl = vi.fn(
            async (_url: RequestInfo | URL, init?: RequestInit) =>
                new Response(
                    init?.method === 'POST'
                        ? JSON.stringify({ id: 'image', name: 'shot.png', mediaType: 'image/png', size: 1 })
                        : !init?.method
                          ? JSON.stringify({
                                image: { id: 'image', name: 'shot.png', mediaType: 'image/png', size: 1 },
                            })
                          : '{"ok":true}'
                )
        );
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl as typeof fetch });
        const file = new File(['x'], 'shot.png', { type: 'image/png' });
        await transport.acquireAnnotationCapture('p', 'draft', 'pin');
        await transport.cancelAnnotationCapture('p', 'draft', 'other');
        await transport.uploadAnnotationImage('p', 'draft', 'pin', file);
        expect(await transport.getAnnotationCapture('p', 'draft', 'pin')).toMatchObject({ id: 'image' });
        expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
            [`${URL_BASE}/v1/projects/p/annotation-capture-pins/pin?draftId=draft`, 'PUT'],
            [`${URL_BASE}/v1/projects/p/annotation-capture-pins/other?draftId=draft&onlyEmpty=1`, 'DELETE'],
            [`${URL_BASE}/v1/projects/p/annotation-images?draftId=draft&pinId=pin&name=shot.png`, 'POST'],
            [`${URL_BASE}/v1/projects/p/annotation-capture-pins/pin?draftId=draft`, undefined],
        ]);
        expect(fetchImpl.mock.calls[2]?.[1]).toMatchObject({
            body: file,
            headers: { authorization: 'Bearer t', 'content-type': 'image/png' },
        });
    });
    it('distinguishes inactive capture pins from missing or active ones with an authenticated status request', async () => {
        const fetchImpl = vi.fn(async () => new Response('{"status":"inactive"}', { status: 200 }));
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl as typeof fetch });
        expect(await transport.getAnnotationCaptureStatus('p', 'draft', 'pin')).toBe('inactive');
        expect(fetchImpl).toHaveBeenCalledWith(
            `${URL_BASE}/v1/projects/p/annotation-capture-pins/pin?draftId=draft&status=1`,
            expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer t' }) })
        );
    });

    it('sends an authenticated draft tombstone request with an encoded draft id', async () => {
        const fetchImpl = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl as typeof fetch });
        await transport.deleteAnnotationDraft('project 1', '@new-chat:project 1:id');
        expect(fetchImpl).toHaveBeenCalledWith(
            `${URL_BASE}/v1/projects/project%201/annotation-drafts?draftId=%40new-chat%3Aproject%201%3Aid`,
            expect.objectContaining({
                method: 'DELETE',
                headers: expect.objectContaining({ authorization: 'Bearer t' }),
            })
        );
    });

    it('reads a bound draft from the authenticated project route', async () => {
        const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ state: 'bound', chatId: 'chat-1' })));
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl as typeof fetch });
        expect(await transport.getAnnotationDraft('project 1', '@new-chat:project 1:id')).toEqual({
            state: 'bound',
            chatId: 'chat-1',
        });
        expect(fetchImpl).toHaveBeenCalledWith(
            `${URL_BASE}/v1/projects/project%201/annotation-drafts?draftId=%40new-chat%3Aproject%201%3Aid`,
            expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer t' }) })
        );
    });
    it('reads a tool image through the authenticated, encoded item route', async () => {
        const fetchImage = vi.fn(async () => new Response('image', { headers: { 'content-type': 'image/png' } }));
        const transport = new TestHttpTransport({ url: URL_BASE, token: 'secret', fetch: fetchImage as typeof fetch });

        expect((await transport.getToolImage('run/1', 'item/1', 'image/1')).type).toBe('image/png');
        expect(fetchImage).toHaveBeenCalledWith(
            `${URL_BASE}/v1/runs/run%2F1/items/item%2F1/images/image%2F1`,
            expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer secret' }) })
        );
    });
    it('uploads the file as the raw body, named in the query, with its media type', async () => {
        const calls: { url: string; init: RequestInit | undefined }[] = [];
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), init });

            return new Response(JSON.stringify({ id: 'a-1', name: 'my shot.png', mediaType: 'image/png', size: 3 }), {
                status: 200,
            });
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl });
        const file = new File(['abc'], 'my shot.png', { type: 'image/png' });

        expect(await transport.uploadAttachment('prj 1', file)).toEqual({
            id: 'a-1',
            name: 'my shot.png',
            mediaType: 'image/png',
            size: 3,
        });
        expect(calls[0]?.url).toBe(`${URL_BASE}/v1/projects/prj%201/attachments?name=my%20shot.png`);
        expect(calls[0]?.init).toMatchObject({
            method: 'POST',
            body: file,
            headers: expect.objectContaining({ 'content-type': 'image/png', authorization: 'Bearer t' }),
        });
    });

    it("sends a file with no media type as binary, and gives the daemon's own reason when it refuses", async () => {
        const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            expect((init?.headers as Record<string, string>)['content-type']).toBe('application/octet-stream');

            return new Response(
                JSON.stringify({ ok: false, error: { code: 'invalid', message: 'The file is over 25 MB' } }),
                { status: 413 }
            );
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl });
        const failure = await transport
            .uploadAttachment('p', new File(['x'], 'big.bin'))
            .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(TransportError);
        expect(failure).toMatchObject({ message: 'The file is over 25 MB', status: 413 });
    });

    it('reads a file back as a blob and deletes an unsent one', async () => {
        const calls: string[] = [];
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push(`${init?.method ?? 'GET'} ${String(input)}`);

            return init?.method === 'DELETE'
                ? new Response('{"ok":true}', { status: 200 })
                : new Response('bytes', { status: 200 });
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: URL_BASE, token: 't', fetch: fetchImpl });

        expect(await (await transport.getAttachment('p', 'a/1')).text()).toBe('bytes');
        await transport.deleteAttachment('p', 'a/1');

        expect(calls).toEqual([
            `GET ${URL_BASE}/v1/projects/p/attachments/a%2F1`,
            `DELETE ${URL_BASE}/v1/projects/p/attachments/a%2F1`,
        ]);
    });

    it('says what the daemon answered when it gave no reason', async () => {
        const transport = new TestHttpTransport({
            url: URL_BASE,
            token: 't',
            fetch: (async () => new Response('', { status: 404 })) as typeof fetch,
        });

        await expect(transport.getAttachment('p', 'nope')).rejects.toMatchObject({ status: 404 });
    });
});

describe('FixtureTransport attachments', () => {
    it('refuses cancellation after an image was uploaded and keeps repeated uploads associated', async () => {
        const transport = new FixtureTransport();
        await transport.acquireAnnotationCapture(FIXTURE_PROJECT_ID, 'draft', 'pin');
        const file = new File(['image'], 'shot.png', { type: 'image/png' });
        const first = await transport.uploadAnnotationImage(FIXTURE_PROJECT_ID, 'draft', 'pin', file);
        expect(await transport.uploadAnnotationImage(FIXTURE_PROJECT_ID, 'draft', 'pin', file)).toEqual(first);
        expect(await transport.getAnnotationCapture(FIXTURE_PROJECT_ID, 'draft', 'pin')).toEqual(first);
        await expect(
            transport.uploadAnnotationImage(
                FIXTURE_PROJECT_ID,
                'draft',
                'pin',
                new File(['other'], 'shot.png', { type: 'image/png' })
            )
        ).rejects.toMatchObject({ status: 409 });
        await expect(transport.cancelAnnotationCapture(FIXTURE_PROJECT_ID, 'draft', 'pin')).rejects.toMatchObject({
            status: 409,
        });
        expect(await (await transport.getAnnotationImage(FIXTURE_PROJECT_ID, 'draft', first.id)).text()).toBe('image');
    });
    it('refuses draft deletion while a capture pin is held and will not reacquire a released pin', async () => {
        const transport = new FixtureTransport();
        await transport.acquireAnnotationCapture(FIXTURE_PROJECT_ID, 'draft', 'pin');
        await expect(transport.deleteAnnotationDraft(FIXTURE_PROJECT_ID, 'draft')).rejects.toMatchObject({
            status: 409,
        });
        await transport.releaseAnnotationCapture(FIXTURE_PROJECT_ID, 'draft', 'pin');
        await expect(transport.acquireAnnotationCapture(FIXTURE_PROJECT_ID, 'draft', 'pin')).rejects.toMatchObject({
            status: 409,
        });
        await transport.deleteAnnotationDraft(FIXTURE_PROJECT_ID, 'draft');
        expect(await transport.getAnnotationDraft(FIXTURE_PROJECT_ID, 'draft')).toEqual({ state: 'discarded' });
    });
    // A chat whose orchestrator has finished, so a message reaches it at once instead of waiting in its queue.
    const chatOf = async (transport: FixtureTransport) =>
        (await transport.getProjectSnapshot(FIXTURE_PROJECT_ID)).chats.find(chat => chat.id === 'c-2')!;

    it('keeps an uploaded file until it is sent, shows it on the message, and then keeps it for good', async () => {
        const transport = new FixtureTransport();
        const chat = await chatOf(transport);
        const attachment = await transport.uploadAttachment(
            FIXTURE_PROJECT_ID,
            // Not `text/plain`: Node 26 reads that type back as `text/plain;charset=utf-8`.
            new File(['hello'], 'notes.md', { type: 'text/markdown' })
        );

        expect(attachment).toMatchObject({ name: 'notes.md', mediaType: 'text/markdown', size: 5 });
        expect(await (await transport.getAttachment(FIXTURE_PROJECT_ID, attachment.id)).text()).toBe('hello');

        const sent = await transport.command({
            type: 'chat.send',
            chatId: chat.id,
            text: '',
            attachmentIds: [attachment.id],
        });
        const items = await transport.getItems({ chatId: chat.id });

        expect(sent.ok).toBe(true);
        expect(items.at(-1)?.body).toEqual({ kind: 'user', text: '', attachments: [attachment] });
        await expect(transport.deleteAttachment(FIXTURE_PROJECT_ID, attachment.id)).rejects.toMatchObject({
            status: 409,
        });
        expect(
            (
                await transport.command({
                    type: 'chat.send',
                    chatId: chat.id,
                    text: 'again',
                    attachmentIds: [attachment.id],
                })
            ).ok
        ).toBe(false);
    });

    it('removes a file that was not sent, and refuses an empty message and a file of another project', async () => {
        const transport = new FixtureTransport();
        const chat = await chatOf(transport);
        const attachment = await transport.uploadAttachment(FIXTURE_PROJECT_ID, new File(['x'], 'a.txt'));

        await transport.deleteAttachment(FIXTURE_PROJECT_ID, attachment.id);

        await expect(transport.getAttachment(FIXTURE_PROJECT_ID, attachment.id)).rejects.toMatchObject({ status: 404 });
        expect((await transport.command({ type: 'chat.send', chatId: chat.id, text: '  ' })).ok).toBe(false);
        expect(
            (await transport.command({ type: 'chat.send', chatId: chat.id, text: 'hi', attachmentIds: ['nope'] })).ok
        ).toBe(false);
    });
});

it('uploads raw task file bytes with authentication and downloads from the task route', async () => {
    const fetchImpl = vi.fn(
        async (_url: RequestInfo | URL, init?: RequestInit) =>
            new Response(init?.method === 'POST' ? JSON.stringify({ id: 'att_1' }) : 'image bytes')
    );
    const transport = new TestHttpTransport({ url: URL_BASE, token: 'secret', fetch: fetchImpl as typeof fetch });
    const file = new File(['hello'], 'a b.png', { type: 'image/png' });
    await transport.uploadTaskAttachment('task 1', file);
    expect(fetchImpl).toHaveBeenCalledWith(
        `${URL_BASE}/v1/tasks/task%201/attachments?name=a%20b.png`,
        expect.objectContaining({
            method: 'POST',
            body: file,
            headers: expect.objectContaining({ authorization: 'Bearer secret', 'content-type': 'image/png' }),
        })
    );
    expect(await (await transport.getTaskAttachment('task 1', 'att_1')).text()).toBe('image bytes');
});
