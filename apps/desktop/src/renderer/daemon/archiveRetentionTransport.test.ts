import { ROUTES } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { createFixtureData } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';
import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';

import type { Chat } from '@clowdy/protocol';

const DAY_MS = 24 * 60 * 60 * 1000;

interface Call {
    url: string;
    method: string | undefined;
    body: string | undefined;
}

/** A transport over a fetch that records each call and answers with `answer`. */
function recording(answer: () => Response) {
    const calls: Call[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method, body: init?.body as string | undefined });

        return answer();
    }) as typeof fetch;

    return { calls, transport: new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl }) };
}

describe('HttpTransport archive retention', () => {
    it('reads the choice in force', async () => {
        const { calls, transport } = recording(() => new Response(JSON.stringify({ value: 14 }), { status: 200 }));

        expect(await transport.getArchiveRetention()).toEqual({ value: 14 });
        expect(calls).toEqual([
            { url: 'http://127.0.0.1:4310/v1/archive-retention', method: undefined, body: undefined },
        ]);
    });

    it('passes on that the stored choice could not be read', async () => {
        const { transport } = recording(
            () => new Response(JSON.stringify({ value: 'never', unreadable: true }), { status: 200 })
        );

        expect(await transport.getArchiveRetention()).toEqual({ value: 'never', unreadable: true });
    });

    it('posts the choice and returns the one the daemon answers with', async () => {
        const { calls, transport } = recording(() => new Response(JSON.stringify({ value: 'never' }), { status: 200 }));

        expect(await transport.setArchiveRetention('never')).toEqual({ value: 'never' });
        expect(calls).toEqual([
            {
                url: `http://127.0.0.1:4310${ROUTES.archiveRetention}`,
                method: 'POST',
                body: JSON.stringify({ value: 'never' }),
            },
        ]);
    });

    it('asks how many chats a choice would delete, with a read that deletes nothing', async () => {
        const { calls, transport } = recording(
            () => new Response(JSON.stringify({ value: 7, chats: 12 }), { status: 200 })
        );

        expect(await transport.previewArchiveRetention(7)).toEqual({ value: 7, chats: 12 });
        expect(calls).toEqual([
            { url: 'http://127.0.0.1:4310/v1/archive-retention/preview?value=7', method: undefined, body: undefined },
        ]);
    });

    it('rejects when the daemon refuses, as an older daemon without the route does', async () => {
        const { transport } = recording(() => new Response('{}', { status: 404 }));

        await expect(transport.getArchiveRetention()).rejects.toMatchObject({ status: 404 });
        await expect(transport.setArchiveRetention(30)).rejects.toMatchObject({ status: 404 });
        await expect(transport.previewArchiveRetention(30)).rejects.toMatchObject({ status: 404 });
    });
});

/** `root` and every chat below it. */
function tree(chats: readonly Chat[], rootId: string): Chat[] {
    const found = [chats.find(chat => chat.id === rootId)!];

    for (let index = 0; index < found.length; index++) {
        found.push(...chats.filter(chat => chat.parentChatId === found[index].id));
    }

    return found;
}

describe('FixtureTransport archive retention', () => {
    it('keeps 30 days in force until a choice is stored, and answers with what it stored', async () => {
        const transport = new FixtureTransport();

        expect(await transport.getArchiveRetention()).toEqual({ value: 30 });
        expect(await transport.setArchiveRetention('never')).toEqual({ value: 'never' });
        expect(await transport.getArchiveRetention()).toEqual({ value: 'never' });
        expect(await transport.setArchiveRetention(7)).toEqual({ value: 7 });
        expect(await transport.getArchiveRetention()).toEqual({ value: 7 });
    });

    it('counts the chats archived for longer than the choice, the threads of a chat with it', async () => {
        const data = createFixtureData();
        const now = Date.now();
        const family = tree(data.chats, 'c-6');
        const threads = family.length - 1;

        expect(threads).toBeGreaterThan(1);
        for (const chat of family) chat.archivedAt = now - 40 * DAY_MS;
        data.chats.find(chat => chat.id === 'c-2')!.archivedAt = now - 10 * DAY_MS;
        data.chats.find(chat => chat.id === 'c-4')!.archivedAt = now - 2 * DAY_MS;
        const transport = new FixtureTransport({ data });

        expect(await transport.previewArchiveRetention(30)).toEqual({ value: 30, chats: family.length });
        expect(await transport.previewArchiveRetention(14)).toEqual({ value: 14, chats: family.length });
        expect(await transport.previewArchiveRetention(7)).toEqual({ value: 7, chats: family.length + 1 });
        expect(await transport.previewArchiveRetention(3)).toEqual({ value: 3, chats: family.length + 1 });
    });

    it('counts nothing for never, and deletes nothing when it counts', async () => {
        const data = createFixtureData();
        for (const chat of tree(data.chats, 'c-6')) chat.archivedAt = Date.now() - 40 * DAY_MS;
        const before = data.chats.length;
        const transport = new FixtureTransport({ data });

        expect(await transport.previewArchiveRetention('never')).toEqual({ value: 'never', chats: 0 });
        expect((await transport.previewArchiveRetention(3)).chats).toBeGreaterThan(0);
        expect(data.chats).toHaveLength(before);
        expect(await transport.getArchiveRetention()).toEqual({ value: 30 });
    });

    it('leaves out a chat when a thread below it is still active or was archived later', async () => {
        const data = createFixtureData();
        const family = tree(data.chats, 'c-6');
        const now = Date.now();

        for (const chat of family) chat.archivedAt = now - 40 * DAY_MS;
        delete family.at(-1)!.archivedAt;
        const transport = new FixtureTransport({ data });

        expect((await transport.previewArchiveRetention(30)).chats).toBe(0);

        family.at(-1)!.archivedAt = now - DAY_MS;

        expect((await transport.previewArchiveRetention(30)).chats).toBe(0);
        expect((await transport.previewArchiveRetention(3)).chats).toBe(0);
    });

    it('counts none in the stock fixtures, where nothing was archived for days', async () => {
        const transport = new FixtureTransport();

        expect((await transport.previewArchiveRetention(3)).chats).toBe(0);
    });
});
