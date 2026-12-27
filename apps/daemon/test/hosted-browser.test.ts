import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostedBrowserReplySchema, ROUTES } from '@clowdy/protocol';

import { LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { HostedBrowser } from '../src/browser/hosted';
import { createRoutes } from '../src/http/routes';
import { cleanTempDirs, startHarness, tempDir, waitFor } from './helpers';

import type { HostedBrowserRequest } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const hasChromium = process.platform === 'linux' && !!process.env.CLOWDY_HOSTED_BROWSER;

function post(body: HostedBrowserRequest): RequestInit {
    return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

test('the hosted browser rejects a collaborator with access to the project', async () => {
    const h = await startHarness();
    try {
        const id = h.personal.id;
        const url = new URL(ROUTES.hostedBrowser(id), h.url);
        const route = createRoutes({
            services: h.daemon.services,
            actorOf: () => memberActor('fixture-backend', 'fixture-member', new Set([id])),
            startedAt: 0,
            version: 'fixture',
            shutdown() {},
            keepOpen() {},
        }).find(candidate => candidate.method === 'POST' && candidate.pattern.test(url.pathname))!;
        const request = new Request(url, post({ action: 'frame', sessionId: randomUUID() }));
        expect(() => route.handle(request, url, [id])).toThrow('Only the machine owner');
    } finally {
        await h.stop();
    }
});

test('the daemon rejects an oversized browser action even without a content length', async () => {
    const h = await startHarness();
    try {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(JSON.stringify({ action: 'close', sessionId: randomUUID() })));
                controller.enqueue(encoder.encode(' '.repeat(4096)));
                controller.close();
            },
        });
        const response = await h.fetch(ROUTES.hostedBrowser(h.personal.id), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
        });
        expect(response.status).toBe(413);
    } finally {
        await h.stop();
    }
});

test.skipIf(process.platform !== 'linux')(
    'browser workers are retired when the process group leader exits',
    async () => {
        const executable = join(tempDir(), 'browser');
        await writeFile(executable, '#!/bin/sh\nsleep 20 &\nprintf "%s\\n" "$!" > "$0.pid"\nexit 1\n', { mode: 0o700 });
        const browser = new HostedBrowser(executable);
        try {
            await expect(
                browser.request(
                    LOCAL_OWNER_ACTOR,
                    'fixture',
                    { action: 'open', sessionId: randomUUID(), url: 'http://localhost/' },
                    new AbortController().signal
                )
            ).rejects.toMatchObject({ code: 'unavailable' });
            const pid = Number(await readFile(`${executable}.pid`, 'utf8'));
            expect(pid).toBeGreaterThan(1);
            await waitFor(async () => {
                // A container's init can leave the stopped worker as a zombie until it reaps the status.
                try {
                    return /\) Z /.test(await readFile(`/proc/${pid}/stat`, 'utf8'));
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
                    throw error;
                }
            }, 'browser worker to stop after its parent exited');
        } finally {
            await browser.stop();
        }
    }
);

test.skipIf(!hasChromium)(
    'the daemon navigates and clicks on its device and closes the browser preview',
    async () => {
        const h = await startHarness();
        let clickedFrom: string | undefined;
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(request, server) {
                if (new URL(request.url).pathname === '/clicked') {
                    clickedFrom = server.requestIP(request)?.address;
                    return new Response(null, { status: 204 });
                }
                return new Response(
                    `<!doctype html>
                    <button style="position:absolute;left:40px;top:40px;width:150px;height:40px"
                      onclick="if(event.isTrusted){document.body.style.background='darkblue'; void fetch('/clicked')}">Click</button>`,
                    {
                        headers: { 'content-type': 'text/html' },
                    }
                );
            },
        });
        const path = ROUTES.hostedBrowser(h.personal.id);
        const sessionId = randomUUID();
        const readFrame = async (request: HostedBrowserRequest) => {
            const reply = await h.fetch(path, post(request));
            const payload: unknown = await reply.json();
            if (!reply.ok) throw new Error(`Preview failed (${reply.status}): ${JSON.stringify(payload)}`);
            return hostedBrowserReplySchema.parse(payload).frame;
        };
        try {
            const url = `${site.url.origin}/page`;
            const initial = await readFrame({ action: 'open', sessionId, url });
            const before = initial ?? (await waitFor(() => readFrame({ action: 'frame', sessionId }), 'browser frame'));
            expect(before.url).toBe(url);
            expect(Buffer.from(before.jpeg, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
            await readFrame({ action: 'click', sessionId, x: 0.1, y: 0.1 });
            expect(await waitFor(() => clickedFrom, 'trusted click on the host')).toBe('127.0.0.1');
            await waitFor(async () => {
                const next = await readFrame({ action: 'frame', sessionId });
                return next && next.jpeg !== before.jpeg && next;
            }, 'frame after click');
            expect((await h.fetch(path, post({ action: 'close', sessionId }))).status).toBe(200);
            expect((await h.fetch(path, post({ action: 'frame', sessionId }))).status).toBe(503);
        } finally {
            site.stop(true);
            await h.stop();
        }
    },
    20_000
);

test.skipIf(!hasChromium)(
    'closing a preview interrupts its outstanding navigation',
    async () => {
        const h = await startHarness();
        let pageRequested = false;
        const release = Promise.withResolvers<void>();
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch() {
                pageRequested = true;
                await release.promise;
                return new Response('Page');
            },
        });
        const path = ROUTES.hostedBrowser(h.personal.id);
        const sessionId = randomUUID();
        const opening = h.fetch(path, post({ action: 'open', sessionId, url: site.url.origin }));
        try {
            await waitFor(() => pageRequested, 'pending navigation to reach the server');
            expect((await h.fetch(path, post({ action: 'close', sessionId }))).status).toBe(200);
            expect((await opening).status).toBe(503);
        } finally {
            release.resolve();
            site.stop(true);
            await h.stop();
            await opening.catch(() => undefined);
        }
    },
    20_000
);

// Break: asynchronous discovery without a reserved lifetime resurrects a preview that was closed.
test.skipIf(process.platform !== 'linux')('closing during engine discovery retires that preview', async () => {
    const discovery = Promise.withResolvers<string | undefined>();
    const discovering = Promise.withResolvers<void>();
    const browser = new HostedBrowser(() => {
        discovering.resolve();
        return discovery.promise;
    });
    const sessionId = randomUUID();
    const signal = new AbortController().signal;
    try {
        const opening = browser
            .request(LOCAL_OWNER_ACTOR, 'fixture', { action: 'open', sessionId, url: 'http://localhost/' }, signal)
            .catch(error => error);
        await discovering.promise;
        const closing = browser.request(LOCAL_OWNER_ACTOR, 'fixture', { action: 'close', sessionId }, signal);
        discovery.resolve(undefined);
        const [failure] = await Promise.all([opening, closing]);
        expect(failure).toMatchObject({ code: 'unavailable', message: 'The browser preview has closed' });
        await expect(
            browser.request(
                LOCAL_OWNER_ACTOR,
                'fixture',
                { action: 'open', sessionId, url: 'http://localhost/' },
                signal
            )
        ).rejects.toMatchObject({ code: 'unavailable', details: { reason: 'browser_not_installed' } });
    } finally {
        discovery.resolve(undefined);
        await browser.stop();
    }
});
