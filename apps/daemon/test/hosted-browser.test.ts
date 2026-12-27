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

test.skipIf(process.platform !== 'linux')('explains the Chromium refusal to start as root', async () => {
    const executable = join(tempDir(), 'browser');
    await writeFile(
        executable,
        `#!/bin/sh
printf '%s' 'Running as root ' >&2
printf '%s\\n' 'without --no-sandbox is not supported' >&2
exit 1
`,
        { mode: 0o700 }
    );
    const browser = new HostedBrowser(executable);
    try {
        await expect(
            browser.request(
                LOCAL_OWNER_ACTOR,
                'fixture',
                { action: 'open', sessionId: randomUUID(), url: 'http://localhost/' },
                new AbortController().signal
            )
        ).rejects.toMatchObject({
            code: 'unavailable',
            details: { reason: 'browser_running_as_root' },
        });
    } finally {
        await browser.stop();
    }
});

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

function jpegSize(jpeg: string): { width: number; height: number } {
    const bytes = Buffer.from(jpeg, 'base64');
    let offset = 2;
    while (offset < bytes.length) {
        const marker = bytes.readUInt16BE(offset);
        const length = bytes.readUInt16BE(offset + 2);
        if (marker === 0xffc0 || marker === 0xffc2)
            return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
        offset += length + 2;
    }
    throw new Error('JPEG has no dimensions');
}

test.skipIf(!hasChromium)(
    'history includes page links and same-document navigation and reload fetches the current entry',
    async () => {
        let loads = 0;
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch(request) {
                if (new URL(request.url).pathname === '/next') loads++;
                return new Response(
                    `<!doctype html>
                    <a href="/next" style="position:absolute;left:0;top:0;width:200px;height:100px">Next</a>
                    <button style="position:absolute;left:0;top:120px;width:200px;height:100px"
                        onclick="history.pushState({}, '', '/same')">Same document</button>
                    <a href="about:blank" style="position:absolute;left:0;top:240px;width:200px;height:100px">Blank</a>`,
                    { headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } }
                );
            },
        });
        const browser = new HostedBrowser(process.env.CLOWDY_HOSTED_BROWSER);
        const sessionId = randomUUID();
        const request = (action: HostedBrowserRequest) =>
            browser.request(LOCAL_OWNER_ACTOR, 'fixture', action, new AbortController().signal);
        const frameAt = (path: string) =>
            waitFor(async () => {
                const { frame } = await request({ action: 'frame', sessionId });
                return frame?.url === `${site.url.origin}${path}` && frame;
            }, `frame at ${path}`);
        try {
            await request({ action: 'open', sessionId, url: `${site.url.origin}/first` });
            expect((await frameAt('/first')).controls).toEqual({
                canGoBack: false,
                canGoForward: false,
                viewport: null,
            });
            await request({ action: 'back', sessionId });
            expect((await frameAt('/first')).controls?.canGoBack).toBe(false);
            await request({ action: 'click', sessionId, x: 0.1, y: 0.1 });
            expect((await frameAt('/next')).controls).toEqual({ canGoBack: true, canGoForward: false, viewport: null });
            await request({ action: 'click', sessionId, x: 0.1, y: 0.28 });
            await frameAt('/same');
            await request({ action: 'back', sessionId });
            expect((await frameAt('/next')).controls?.canGoForward).toBe(true);
            await request({ action: 'back', sessionId });
            expect((await frameAt('/first')).controls).toEqual({
                canGoBack: false,
                canGoForward: true,
                viewport: null,
            });
            await request({ action: 'forward', sessionId });
            await frameAt('/next');
            const beforeReload = loads;
            await request({ action: 'reload', sessionId });
            await waitFor(() => loads > beforeReload, 'reload to fetch the current page');
            await frameAt('/next');
            await request({ action: 'forward', sessionId });
            await frameAt('/same');
            await request({ action: 'click', sessionId, x: 0.1, y: 0.45 });
            const blank = await waitFor(async () => {
                const { frame } = await request({ action: 'frame', sessionId });
                return frame?.url === 'about:blank' && frame;
            }, 'blank page with history controls');
            expect(blank.controls).toEqual({ canGoBack: true, canGoForward: false, viewport: null });
            expect(jpegSize(blank.jpeg)).toEqual({ width: 800, height: 600 });
            await request({ action: 'back', sessionId });
            expect((await frameAt('/same')).controls?.canGoForward).toBe(false);
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    30_000
);

const viewports = [
    { name: 'mobile with viewport meta', width: 390, height: 844, deviceScaleFactor: 3, mobile: true, meta: true },
    { name: 'mobile without viewport meta', width: 390, height: 844, deviceScaleFactor: 3, mobile: true, meta: false },
    { name: 'large desktop', width: 3840, height: 2160, deviceScaleFactor: 1.5, mobile: false, meta: true },
];

test.skipIf(!hasChromium).each(viewports)(
    'emulation preserves dimensions, bounded capture and trusted input for $name',
    async ({ name: _name, meta, ...viewport }) => {
        let report:
            | {
                  width: number;
                  height: number;
                  dpr: number;
                  touch: number;
                  visibleWidth: number;
                  visibleHeight: number;
                  ua: string;
                  x: number;
                  y: number;
                  scroll: number;
              }
            | undefined;
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                if (new URL(request.url).pathname === '/report') {
                    report = await request.json();
                    return new Response(null, { status: 204 });
                }
                return new Response(
                    `<!doctype html>${meta ? '<meta name="viewport" content="width=device-width,initial-scale=1">' : ''}
                    <style>html,body{margin:0}html{scrollbar-width:none}body{height:20000px;background:linear-gradient(#036,#9cf)}
                    button{position:fixed;left:65vw;top:65vh;width:20vw;height:20vh;background:#e33}</style>
                    <button>Target</button><script>
                    const target = document.querySelector('button');
                    const place = () => Object.assign(target.style, {
                        left:(visualViewport.offsetLeft + visualViewport.width * .65)+'px',
                        top:(visualViewport.offsetTop + visualViewport.height * .65)+'px',
                        width:(visualViewport.width * .2)+'px',height:(visualViewport.height * .2)+'px'
                    });
                    visualViewport.onresize = visualViewport.onscroll = place;
                    place();
                    target.onclick = event => {
                        if (!event.isTrusted) return;
                        fetch('/report', {method:'POST',body:JSON.stringify({width:innerWidth,height:innerHeight,
                            dpr:devicePixelRatio,touch:navigator.maxTouchPoints,ua:navigator.userAgent,
                            visibleWidth:visualViewport.width,visibleHeight:visualViewport.height,
                            x:event.clientX,y:event.clientY,scroll:visualViewport.pageTop})});
                    };
                    </script>`,
                    { headers: { 'content-type': 'text/html' } }
                );
            },
        });
        const browser = new HostedBrowser(process.env.CLOWDY_HOSTED_BROWSER);
        const sessionId = randomUUID();
        const request = (action: HostedBrowserRequest) =>
            browser.request(LOCAL_OWNER_ACTOR, 'fixture', action, new AbortController().signal);
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            await request({ action: 'viewport', sessionId, viewport });
            await request({ action: 'reload', sessionId });
            const frame = await waitFor(
                async () => (await request({ action: 'frame', sessionId })).frame,
                'emulated frame'
            );
            expect(frame.controls?.viewport).toEqual(viewport);
            expect(frame.jpeg.length).toBeLessThanOrEqual(1024 * 1024);
            const size = jpegSize(frame.jpeg);
            expect(size.width).toBeGreaterThan(200);
            expect(size.width).toBeLessThanOrEqual(800);
            expect(size.height).toBeLessThanOrEqual(600);
            expect(Math.abs(size.width / size.height - viewport.width / viewport.height)).toBeLessThan(0.02);
            const initial = await waitFor(async () => {
                await request({ action: 'frame', sessionId });
                await request({ action: 'click', sessionId, x: 0.75, y: 0.75 });
                return report;
            }, 'trusted emulated click');
            expect(initial.dpr).toBe(viewport.deviceScaleFactor);
            expect(initial.touch).toBe(viewport.mobile ? 5 : 0);
            expect(initial.width).toBe(meta ? viewport.width : 980);
            expect(initial.height).toBeCloseTo((initial.width * viewport.height) / viewport.width, -1);
            expect(Math.abs(initial.x - initial.visibleWidth * 0.75)).toBeLessThanOrEqual(1);
            expect(Math.abs(initial.y - initial.visibleHeight * 0.75)).toBeLessThanOrEqual(1);
            if (viewport.mobile) expect(initial.ua).toContain('Android');
            report = undefined;
            await request({ action: 'scroll', sessionId, x: 0.5, y: 0.5, deltaY: 500 });
            await waitFor(async () => {
                await request({ action: 'click', sessionId, x: 0.75, y: 0.75 });
                return report && report.scroll > 0 && report;
            }, 'scroll and click in the emulated viewport');
            await request({ action: 'viewport', sessionId, viewport: null });
            await request({ action: 'reload', sessionId });
            const reset = await waitFor(
                async () => (await request({ action: 'frame', sessionId })).frame,
                'Auto frame'
            );
            expect(reset.controls?.viewport).toBeNull();
            expect(jpegSize(reset.jpeg)).toEqual({ width: 800, height: 600 });
            report = undefined;
            await request({ action: 'click', sessionId, x: 0.75, y: 0.75 });
            const auto = await waitFor(() => report, 'trusted Auto click');
            expect(auto).toMatchObject({ width: 800, height: 600, dpr: 1, touch: 0 });
            expect(auto.ua).not.toContain('Android');
            if (viewport.mobile)
                expect(initial.ua.match(/Chrome\/(\d+)/)?.[1]).toBe(auto.ua.match(/Chrome\/(\d+)/)?.[1]);
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    30_000
);

test('keyboard support is advertised only by successful streaming opens', async () => {
    const h = await startHarness();
    const browser = new HostedBrowser();
    browser.request = async () => ({});
    h.daemon.services.hostedBrowser = browser;
    const sessionId = randomUUID();
    const open: HostedBrowserRequest = { action: 'open', sessionId, url: 'http://localhost/' };
    const path = ROUTES.hostedBrowser(h.personal.id);
    try {
        expect(await (await h.fetch(path, post(open))).json()).toEqual({});
        expect(await (await h.fetch(`${path}?stream=1`, post(open))).json()).toEqual({
            keyboard: true,
            pointer: true,
            inputWindow: 4,
        });
        expect(await (await h.fetch(`${path}?stream=1`, post({ action: 'frame', sessionId }))).json()).toEqual({});
        browser.request = async () => {
            throw new Error('fixture');
        };
        const failed = await h.fetch(`${path}?stream=1`, post(open));
        expect(failed.ok).toBe(false);
        expect(((await failed.json()) as { keyboard?: unknown }).keyboard).toBeUndefined();
    } finally {
        await h.stop();
    }
});
