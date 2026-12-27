import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { HostedBrowser } from '../src/browser/hosted';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { AddressInfo, Socket } from 'node:net';
import type { HostedBrowserRequest } from '@clowdy/protocol';
import type { HostedBrowserFrame, HostedBrowserStream } from '../src/browser/hosted-stream';

afterAll(cleanTempDirs);

const isLinux = process.platform === 'linux';
const hasChromium = isLinux && !!process.env.CLOWDY_HOSTED_BROWSER;

function session(options: { executable?: string; idleMs?: number } = {}) {
    const browser = new HostedBrowser(options.executable ?? process.env.CLOWDY_HOSTED_BROWSER, options);
    const sessionId = randomUUID();
    const signal = new AbortController().signal;
    return {
        browser,
        sessionId,
        request: (action: HostedBrowserRequest) => browser.request(LOCAL_OWNER_ACTOR, 'fixture', action, signal),
        subscribe: (from = signal) => browser.subscribe(LOCAL_OWNER_ACTOR, 'fixture', sessionId, from),
    };
}

function serve(html: string, reports: Record<string, unknown>[] = []) {
    return Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            if (new URL(request.url).pathname === '/report') {
                reports.push((await request.json()) as Record<string, unknown>);
                return new Response(null, { status: 204 });
            }
            return new Response(`<!doctype html>${html}`, { headers: { 'content-type': 'text/html' } });
        },
    });
}

/** Reads until a frame matches. The test's own timeout is the limit. */
async function frameOf(
    stream: HostedBrowserStream,
    matches: (frame: HostedBrowserFrame) => boolean = () => true
): Promise<HostedBrowserFrame> {
    for await (const frame of { [Symbol.asyncIterator]: () => ({ next: () => stream.next() }) }) {
        if (matches(frame)) return frame;
    }
    throw new Error('The stream ended');
}

const REPORT_CLICKS = `<script>
    document.addEventListener('click', event => event.isTrusted && fetch('/report', { method: 'POST',
        body: JSON.stringify({ x: event.clientX, y: event.clientY, width: innerWidth, dpr: devicePixelRatio }) }));
</script>`;

interface Message {
    id: number;
    method: string;
    params: Record<string, unknown>;
}

/** A browser whose side of the debugging pipe the test plays. Replies wait while their method is in `held`. */
async function fakeBrowser() {
    const results: Record<string, object> = {
        'Target.getTargets': { targetInfos: [{ targetId: 'tab', type: 'page', url: 'about:blank' }] },
        'Target.attachToTarget': { sessionId: 'ours' },
        'Page.getLayoutMetrics': { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } },
        'Target.getTargetInfo': { targetInfo: { url: 'chrome://hidden' } },
        'Page.getNavigationHistory': { currentIndex: 0, entries: [{ id: 1, url: 'http://localhost/' }] },
    };
    const received: Message[] = [];
    const held = new Set<string>();
    const waiting: Message[] = [];
    let pipe: Socket | undefined;
    let exited = false;
    const send = (message: object) => pipe?.write(`${JSON.stringify(message)}\0`);
    const reply = ({ id, method }: Message) => send({ id, result: results[method] ?? {} });
    const server = createServer(socket => {
        pipe = socket;
        let unread = '';
        socket.on('error', () => undefined);
        socket.on('close', () => {
            exited = true;
        });
        socket.on('data', data => {
            const texts = (unread + data).split('\0');
            unread = texts.pop()!;
            for (const text of texts) {
                const message = JSON.parse(text) as Message;
                received.push(message);
                if (held.has(message.method)) waiting.push(message);
                else reply(message);
            }
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const executable = join(tempDir(), 'browser');
    await writeFile(
        executable,
        `#!${process.execPath}
const fs = require('node:fs');
const socket = require('node:net').connect(${(server.address() as AddressInfo).port}, '127.0.0.1');
fs.createReadStream(null, { fd: 3 }).on('data', data => socket.write(data));
socket.on('data', data => {
    for (let at = 0; at < data.length;) {
        try { at += fs.writeSync(4, data, at); } catch (error) { if (error.code !== 'EAGAIN') throw error; }
    }
});
`,
        { mode: 0o700 }
    );
    const emit = (method: string, params: object, from: string | undefined = 'ours') =>
        send({ method, params, sessionId: from });
    const count = (method: string) => received.filter(message => message.method === method).length;
    return {
        executable,
        held,
        results,
        send,
        count,
        exited: () => exited,
        release(method: string) {
            held.delete(method);
            for (const message of waiting.splice(0)) reply(message);
        },
        frame: (text: string, { at = (Date.now() + 5) as unknown, from = 'ours' as string | undefined } = {}) => {
            const metadata = { pageScaleFactor: 1, deviceWidth: 800, deviceHeight: 600, scrollOffsetX: 0 };
            send({
                method: 'Page.screencastFrame',
                sessionId: from,
                params: {
                    sessionId: 1,
                    data: Buffer.from(text).toString('base64'),
                    metadata: {
                        ...metadata,
                        scrollOffsetY: 0,
                        timestamp: typeof at === 'number' ? at / 1000 : (at ?? undefined),
                    },
                },
            });
        },
        navigated: (url: string, parentId?: string) =>
            emit('Page.frameNavigated', { frame: { id: parentId ? 'child' : 'tab', parentId, url } }),
        emit,
        received: (method: string, times: number) => waitFor(() => count(method) >= times, `${times} ${method}`),
        stop: () => server.close(),
    };
}

const CLICK = 'Input.dispatchMouseEvent';
const START = 'Page.startScreencast';
const HISTORY = 'Page.getNavigationHistory';

/** A session on a fake browser with one frame shown. */
async function shown(options: { idleMs?: number } = {}) {
    const fake = await fakeBrowser();
    const tab = session({ executable: fake.executable, ...options });
    await tab.request({ action: 'open', sessionId: tab.sessionId, url: 'http://localhost/' });
    fake.navigated('http://localhost/');
    const stream = await tab.subscribe();
    // The navigation above gets a capture of its own, after which nothing is on its way.
    await fake.received(START, 2);
    fake.frame('first');
    const first = await frameOf(stream);
    const click = (from: HostedBrowserStream, revision: number) =>
        from.control({ action: 'click', sessionId: tab.sessionId, x: 0.5, y: 0.5 }, revision);
    return {
        ...tab,
        fake,
        stream,
        first,
        click,
        async stop() {
            await tab.browser.stop();
            fake.stop();
        },
    };
}

/** A scoped tab, whose live access check would be a round trip to the relay. */
async function scopedTab() {
    const fake = await fakeBrowser();
    Object.assign(fake.results, {
        'Page.navigate': { frameId: 'tab' },
        'Page.getFrameTree': { frameTree: { frame: { id: 'tab', url: 'http://localhost/' } } },
        'Target.getTargetInfo': { targetInfo: { url: 'http://localhost/', title: '' } },
    });
    const { browser, sessionId, subscribe } = session({ executable: fake.executable });
    const access = new AbortController();
    let checks = 0;
    await browser.openScoped(
        LOCAL_OWNER_ACTOR,
        'fixture',
        sessionId,
        'http://localhost/',
        {
            lifetime: access.signal,
            authorize: async () => {
                checks++;
            },
            assertCurrent: () => access.signal.throwIfAborted(),
        },
        new AbortController().signal
    );
    fake.navigated('http://localhost/');
    const stream = await subscribe();
    // As in `shown`, the capture after the navigation must have started.
    await fake.received(START, 2);
    return {
        fake,
        stream,
        sessionId,
        access,
        checks: () => checks,
        async stop() {
            await browser.stop();
            fake.stop();
        },
    };
}

test.skipIf(!isLinux)('frames and input of an admitted viewer need no live access check', async () => {
    const tab = await scopedTab();
    try {
        const admitted = tab.checks();
        let revision = 0;
        for (let i = 0; i < 5; i++) {
            tab.fake.frame(`frame ${i}`);
            ({ revision } = await frameOf(tab.stream));
            await tab.stream.control({ action: 'click', sessionId: tab.sessionId, x: 0.5, y: 0.5 }, revision);
        }
        expect(tab.checks()).toBe(admitted);
        // Revocation is pushed, and ends the stream without another check.
        const waiting = tab.stream.next();
        tab.access.abort();
        expect((await waiting).done).toBe(true);
        await expect(
            tab.stream.control({ action: 'click', sessionId: tab.sessionId, x: 0.5, y: 0.5 }, revision)
        ).rejects.toThrow();
        expect(tab.checks()).toBe(admitted);
    } finally {
        await tab.stop();
    }
});

test.skipIf(!isLinux)('typing survives frames in the page and an address that changes with each key', async () => {
    const tab = await shown();
    try {
        tab.fake.results['Page.getFrameTree'] = {
            frameTree: {
                frame: { id: 'tab', url: 'http://localhost/' },
                childFrames: [{ frame: { id: 'ad', url: 'about:srcdoc' } }],
            },
        };
        const { sessionId } = tab;
        for (const [index, text] of ['a', 'b', 'c'].entries()) {
            tab.fake.held.add('Input.insertText');
            const typed = tab.stream.control({ action: 'type', sessionId, text }, tab.first.revision);
            await tab.fake.received('Input.insertText', index + 1);
            tab.fake.emit('Page.navigatedWithinDocument', { frameId: 'tab', url: `http://localhost/?q=${text}` });
            tab.fake.release('Input.insertText');
            await typed;
        }
        await tab.stream.control({ action: 'key', sessionId, key: 'Enter' }, tab.first.revision);
        expect(tab.fake.count('Input.dispatchKeyEvent')).toBe(2);
        expect(tab.stream.closed).toBe(false);
    } finally {
        await tab.stop();
    }
});

test.skipIf(!isLinux)('a hover that an ad outran is dropped, and what is typed after it arrives', async () => {
    const { fake, stream, sessionId, first, stop } = await shown();
    try {
        const pointer = { action: 'pointer', sessionId, x: 0.5, y: 0.5 } as const;
        const during = async (action: Parameters<typeof stream.control>[0]) => {
            fake.held.add('Input.dispatchMouseEvent');
            const sent = stream.control(action, first.revision);
            const outcome = sent.then(
                () => 'ok',
                error => error.code
            );
            await fake.received('Input.dispatchMouseEvent', fake.count('Input.dispatchMouseEvent') + 1);
            fake.emit('Page.frameNavigated', { frame: { id: 'ad', parentId: 'tab', url: 'http://ads.test/' } });
            fake.release('Input.dispatchMouseEvent');
            return outcome;
        };
        expect(await during({ ...pointer, phase: 'move' })).toBe('ok');
        await stream.control({ action: 'type', sessionId, text: 'a' }, first.revision);
        expect(fake.count('Input.insertText')).toBe(1);
        // A press is meant for what was under it.
        expect(await during({ ...pointer, phase: 'down', button: 'left' })).toBe('conflict');
        // A drag that lost its button has to be heard of, or the page would see the rest of it as a hover.
        await stream.control({ ...pointer, phase: 'down', button: 'left' }, first.revision);
        expect(await during({ ...pointer, phase: 'move' })).toBe('conflict');
        expect(await during({ ...pointer, phase: 'move' })).toBe('ok');
    } finally {
        await stop();
    }
});

// Break: an event matched by its method alone shows another target.
test.skipIf(!isLinux)('frames share the pipe with replies and come only from the tab of the session', async () => {
    const { fake, stream, stop } = await shown();
    try {
        // Together these exceed the limit of one message.
        for (let index = 0; index < 6; index++) fake.frame(index + '-'.repeat(500_000));
        fake.frame('newest');
        fake.frame('foreign', { from: 'other' });
        fake.send({ method: 'Page.screencastFrame', params: { sessionId: 1, data: '', metadata: {} } });
        expect((await frameOf(stream, frame => frame.data.length < 100)).data.toString()).toBe('newest');
        const waiting = stream.next();
        await expect(stream.next()).rejects.toMatchObject({ code: 'conflict' });
        stream.close();
        expect(await waiting).toEqual({ done: true, value: undefined });
    } finally {
        await stop();
    }
});

// Break: a picture read before the navigation takes the address and controls of the page after it, and its revision
// lets a click through to that page.
test.skipIf(!isLinux).each([
    { name: 'the page opens another', url: 'http://localhost/next' },
    { name: 'the page reloads at the same address', url: 'http://localhost/' },
])('a frame and input of the earlier page end when $name', async ({ url }) => {
    const { fake, stream, first, click, stop } = await shown();
    try {
        fake.held.add(HISTORY);
        const asked = fake.count(HISTORY);
        const next = stream.next();
        fake.frame('old');
        await fake.received(HISTORY, asked + 1);
        const casts = fake.count(START);
        fake.navigated(url);
        const navigatedAt = Date.now();
        fake.results[HISTORY] = { currentIndex: 0, entries: [{ id: 2, url }] };
        fake.release(HISTORY);
        // Encoded late: it arrives in the page's new capture and carries the time it was taken.
        await fake.received(START, casts + 1);
        fake.frame('late', { at: navigatedAt + 15 });
        await expect(click(stream, first.revision)).rejects.toMatchObject({ code: 'conflict' });
        fake.frame('new');
        const frame = (await next).value!;
        expect(frame.data.toString()).toBe('new');
        expect(frame.url).toBe(url);
        expect(frame.revision).toBeGreaterThan(first.revision);
        expect(fake.count(CLICK)).toBe(0);
        await click(stream, frame.revision);
        expect(fake.count(CLICK)).toBe(2);
    } finally {
        await stop();
    }
});

// Break: a picture without a usable capture time passes for one of the new page, or the viewer waits for good.
test.skipIf(!isLinux).each([
    { name: 'no capture time after a page opened', url: 'http://localhost/next', at: () => null },
    { name: 'no capture time after a reload', url: 'http://localhost/', at: () => null },
    { name: 'a capture time that is no number', url: 'http://localhost/next', at: () => 'soon' },
    { name: 'a capture time far ahead', url: 'http://localhost/', at: () => Date.now() + 60_000 },
])(
    'a stream with $name fails in bounded time and keeps the tab',
    async ({ url, at }) => {
        const { fake, stream, first, click, subscribe, request, sessionId, stop } = await shown();
        const pictures = setInterval(() => fake.frame('unverified', { at: at() }), 50);
        try {
            fake.results[HISTORY] = { currentIndex: 0, entries: [{ id: 2, url }] };
            fake.navigated(url);
            const startedAt = performance.now();
            const next = stream.next().then(
                () => 'a frame',
                error => error
            );
            await Bun.sleep(500);
            await expect(click(stream, first.revision)).rejects.toMatchObject({ code: 'conflict' });
            expect(await next).toMatchObject({ code: 'unavailable' });
            expect(performance.now() - startedAt).toBeLessThan(8_000);
            await expect(stream.next()).rejects.toMatchObject({ code: 'unavailable' });
            await expect(click(stream, first.revision)).rejects.toMatchObject({ code: 'unavailable' });
            expect(fake.count(CLICK)).toBe(0);
            clearInterval(pictures);

            // The older requests still work on the same tab, and so does another stream once pictures can be verified.
            expect(fake.exited()).toBe(false);
            await request({ action: 'click', sessionId, x: 0.5, y: 0.5 });
            expect(fake.count(CLICK)).toBe(2);
            const again = await subscribe();
            fake.frame('verified');
            expect(await frameOf(again)).toMatchObject({ url, data: Buffer.from('verified') });
        } finally {
            clearInterval(pictures);
            await stop();
        }
    },
    15_000
);

test.skipIf(!isLinux)(
    'a frame with an undisplayable address cannot cancel the capture deadline',
    async () => {
        const { fake, stream, stop } = await shown();
        const pictures = setInterval(() => fake.frame('new page'), 50);
        try {
            fake.navigated(`http://localhost/${'a'.repeat(2048)}`);
            await expect(stream.next()).rejects.toMatchObject({ code: 'unavailable' });
        } finally {
            clearInterval(pictures);
            await stop();
        }
    },
    15_000
);

test.skipIf(!isLinux)('a stream recovers when a later capture can be verified', async () => {
    const { fake, stream, first, stop } = await shown();
    try {
        const casts = fake.count(START);
        fake.navigated('http://localhost/');
        const next = stream.next();
        fake.frame('unverified', { at: null });
        await fake.received(START, casts + 2);
        fake.frame('verified');
        const frame = (await next).value!;
        expect(frame.data.toString()).toBe('verified');
        expect(frame.revision).toBeGreaterThan(first.revision);
        // Nothing is left that would end a stream on a still page.
        const later = fake.count(START);
        const waiting = stream.next();
        await Bun.sleep(1_500);
        expect(fake.count(START)).toBe(later);
        fake.frame('changed');
        expect((await waiting).value!.data.toString()).toBe('changed');
    } finally {
        await stop();
    }
});

test.skipIf(!isLinux)('input waits out a navigation and child frames do not affect it', async () => {
    const { fake, stream, first, click, sessionId, stop } = await shown();
    try {
        await stream.control({ action: 'reload', sessionId });
        await expect(click(stream, first.revision)).rejects.toMatchObject({ code: 'conflict' });
        fake.emit('Page.frameStoppedLoading', { frameId: 'child' });
        await expect(click(stream, first.revision)).rejects.toMatchObject({ code: 'conflict' });
        // The reload was given up before it replaced the page, so what is shown is still the page.
        fake.emit('Page.frameStoppedLoading', { frameId: 'tab' });
        fake.navigated('http://localhost/child', 'tab');
        fake.emit('Page.navigatedWithinDocument', { frameId: 'child', url: 'http://localhost/child#part' });
        fake.frame('still');
        const still = await frameOf(stream);
        expect(still).toMatchObject({ revision: first.revision, url: 'http://localhost/' });
        await click(stream, first.revision);
        expect(fake.count(CLICK)).toBe(2);
    } finally {
        await stop();
    }
});

test.skipIf(!isLinux)('a replaced viewer changes nothing for the next one', async () => {
    const { fake, stream, first, click, subscribe, stop } = await shown();
    try {
        fake.held.add(HISTORY);
        const asked = fake.count(HISTORY);
        const next = stream.next();
        fake.frame('old');
        await fake.received(HISTORY, asked + 1);
        const later = await subscribe();
        fake.release(HISTORY);
        expect(await next).toEqual({ done: true, value: undefined });
        await expect(click(stream, first.revision)).rejects.toMatchObject({ code: 'unavailable' });
        await expect(click(later, first.revision)).rejects.toMatchObject({ code: 'conflict' });
        fake.frame('new');
        const frame = await frameOf(later);
        await click(later, frame.revision);
        expect(fake.count(CLICK)).toBe(2);
    } finally {
        await stop();
    }
});

// Break: the idle time of the detached tab ends while a viewer attaches, and closes the browser under it.
test.skipIf(!isLinux)('a session outlives its idle time while viewers attach, and not after', async () => {
    const idleMs = 150;
    const { fake, stream, subscribe, stop } = await shown({ idleMs });
    try {
        stream.close();
        fake.held.add(START);
        const attaching = subscribe();
        const replacing = subscribe();
        await Bun.sleep(idleMs * 3);
        expect(fake.exited()).toBe(false);
        fake.release(START);
        expect((await attaching).closed).toBe(true);
        const attached = await replacing;
        fake.frame('attached');
        expect((await frameOf(attached)).data.toString()).toBe('attached');
        attached.close();

        // Viewers that give up while they attach are limited in number and leave nothing behind.
        fake.held.add(START);
        const leaving = Array.from({ length: 5 }, () => new AbortController());
        const attempts = leaving.map(({ signal }) => subscribe(signal));
        await expect(attempts[4]).rejects.toMatchObject({ code: 'conflict' });
        for (const viewer of leaving) viewer.abort();
        await Bun.sleep(idleMs * 3);
        expect(fake.exited()).toBe(false);
        const stops = fake.count('Page.stopScreencast');
        fake.release(START);
        const ended = await Promise.allSettled(attempts.slice(0, 4));
        for (const result of ended) expect(result.status === 'rejected' || result.value.closed).toBe(true);
        expect(fake.count('Page.stopScreencast')).toBeGreaterThanOrEqual(stops);
        await waitFor(() => fake.exited(), 'the idle session to close');
        await expect(subscribe()).rejects.toMatchObject({ code: 'unavailable' });
    } finally {
        await stop();
    }
});

test.skipIf(!hasChromium)(
    'a viewer that stops reading delays no input and gets only the newest frame',
    async () => {
        const reports: Record<string, unknown>[] = [];
        const site = serve(
            `<style>@keyframes move{to{transform:translateX(600px)}}
            div{width:100px;height:100px;background:red;animation:move 1s linear infinite alternate}</style><div></div>${REPORT_CLICKS}`,
            reports
        );
        const { browser, sessionId, request, subscribe } = session();
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            const stream = await subscribe();
            const first = await frameOf(stream, frame => frame.url.startsWith(site.url.origin));
            expect(first.format).toBe('jpeg');
            expect(first.data.subarray(0, 2).toString('hex')).toBe('ffd8');
            // Nothing reads while the page animates and takes ten clicks.
            for (let index = 0; index < 10; index++)
                await stream.control({ action: 'click', sessionId, x: (index + 1) / 20, y: 0.5 }, first.revision);
            await waitFor(() => reports.length === 10, 'ten clicks without a frame being read');
            expect(reports.map(report => report.x).sort((a, b) => Number(a) - Number(b))).toEqual(
                Array.from({ length: 10 }, (_, index) => (index + 1) * 40)
            );
            await Bun.sleep(500);
            const newest = await frameOf(stream);
            const following = await frameOf(stream);
            expect(newest.sequence).toBeGreaterThan(first.sequence + 3);
            // A queue would still hold the frames that came right after the first one.
            expect(following.sequence - newest.sequence).toBeLessThan(5);
            // The page moves on for a second, but its capture pauses soon after the viewer falls behind.
            await Bun.sleep(1000);
            const resumed = await frameOf(stream);
            expect(resumed.sequence - following.sequence).toBeLessThan(20);
            expect(resumed.data.equals(following.data)).toBe(false);
            expect((await frameOf(stream)).sequence).toBeGreaterThan(resumed.sequence);
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

test.skipIf(!hasChromium)(
    'frames follow navigation in order and a failed navigation keeps the tab',
    async () => {
        const site = serve('<body style="background:green">One</body>');
        const other = serve('<body style="background:blue">Two</body>');
        const { browser, sessionId, request, subscribe } = session();
        // Another site replaces the renderer.
        const elsewhere = `http://localhost:${other.port}/`;
        try {
            await request({ action: 'open', sessionId, url: `${site.url.origin}/one` });
            const stream = await subscribe();
            await frameOf(stream, frame => frame.url.endsWith('/one'));
            await Promise.all([
                stream.control({ action: 'open', sessionId, url: `${site.url.origin}/two` }),
                stream.control({ action: 'open', sessionId, url: elsewhere }),
                stream.control({ action: 'back', sessionId }),
            ]);
            const back = await frameOf(stream, frame => frame.url.endsWith('/two') && frame.controls.canGoForward);
            expect(back.controls).toEqual({ canGoBack: true, canGoForward: true, viewport: null });
            await stream.control({ action: 'forward', sessionId });
            await frameOf(stream, frame => frame.url === elsewhere);
            const closedPort = serve('');
            const refused = closedPort.url.origin;
            closedPort.stop(true);
            await expect(stream.control({ action: 'open', sessionId, url: refused })).rejects.toMatchObject({
                code: 'unavailable',
            });
            await stream.control({ action: 'open', sessionId, url: `${site.url.origin}/three` });
            await frameOf(stream, frame => frame.url.endsWith('/three'));
        } finally {
            await browser.stop();
            site.stop(true);
            other.stop(true);
        }
    },
    20_000
);

// Break: history names the entry that is loading, and a canceled load or a script's address change paints nothing.
test.skipIf(!hasChromium)(
    'frames name the page on screen through a canceled navigation and a change without a paint',
    async () => {
        let hold = false;
        const release = Promise.withResolvers<void>();
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                if (hold) await release.promise;
                const script = request.url.endsWith('/push')
                    ? `<script>setTimeout(() => history.pushState({}, '', '/pushed'), 300)</script>`
                    : '';
                return new Response(`<!doctype html><body>Page${script}`, {
                    headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
                });
            },
        });
        const { browser, sessionId, request, subscribe } = session();
        const open = (path: string): HostedBrowserRequest & { action: 'open' } => ({
            action: 'open',
            sessionId,
            url: `${site.url.origin}${path}`,
        });
        try {
            await request(open('/one'));
            const first = await subscribe();
            await first.control(open('/two'));
            await frameOf(first, frame => frame.url.endsWith('/two') && frame.controls.canGoBack);
            hold = true;
            await first.control({ action: 'back', sessionId });
            // The viewer attaches while the earlier page loads and still sees the later one.
            const stream = await subscribe();
            expect((await frameOf(stream)).url).toEndWith('/two');
            await stream.control({ action: 'forward', sessionId });
            const settled = await frameOf(stream, frame => frame.controls.canGoBack);
            expect(settled.url).toEndWith('/two');
            expect(settled.controls.canGoForward).toBe(false);
            hold = false;
            await stream.control(open('/push'));
            await frameOf(stream, frame => frame.url.endsWith('/pushed'));
        } finally {
            release.resolve();
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

// Break: pictures of the earlier page still arrive after Chromium reports the navigation.
test.skipIf(!hasChromium)(
    'a page that navigates by itself never shows the earlier page as its own or takes its clicks',
    async () => {
        const clicks: string[] = [];
        let busy = true;
        const served: string[] = [];
        const text = `<style>@keyframes move{to{transform:translateX(9px)}}p{animation:move .3s linear infinite alternate}</style>
            <p>${'The quick brown fox jumps over the lazy dog. '.repeat(400)}</p>`;
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                const { pathname, searchParams } = new URL(request.url);
                if (pathname === '/clicked') {
                    clicks.push(searchParams.get('page')!);
                    return new Response(null, { status: 204 });
                }
                if (pathname === '/redirect') return Response.redirect('/plain', 302);
                // The same address first shows a busy page and then a plain one.
                const kind = pathname === '/plain' || (pathname === '/same' && !busy) ? 'plain' : 'busy';
                served.push(kind);
                return new Response(
                    `<!doctype html><script>onclick = () => fetch('/clicked?page=${kind}')
                    addEventListener('wheel', () => ${searchParams.get('leave') ?? 'location.reload()'}, { once: true })</script>
                    <body>${kind === 'busy' ? text : 'Plain'}</body>`,
                    { headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } }
                );
            },
        });
        const { browser, sessionId, request, subscribe } = session();
        const leaving = [
            `/busy?leave=${encodeURIComponent("location.href = '/plain'")}`,
            `/busy?leave=${encodeURIComponent("location.href = '/redirect'")}`,
            '/same',
        ];
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            const stream = await subscribe();
            for (let round = 0; round < 12; round++) {
                const url = new URL(leaving[round % leaving.length], site.url).href;
                busy = true;
                await stream.control({ action: 'open', sessionId, url });
                const before = await frameOf(stream, frame => frame.url === url);
                expect(before.data.length).toBeGreaterThan(40_000);
                busy = false;
                served.length = 0;
                await stream.control({ action: 'scroll', sessionId, x: 0.5, y: 0.5, deltaY: 10 }, before.revision);
                await waitFor(() => served.includes('plain'), 'the page to leave');
                // The viewer still shows the earlier page.
                await Bun.sleep(30);
                // A busy device can take longer to replace it, and until then a click is still for that page.
                const click = { action: 'click', sessionId, x: 0.5, y: 0.5 } as const;
                const refused = () =>
                    stream.control(click, before.revision).then(
                        () => false,
                        error => error.code === 'conflict'
                    );
                await waitFor(refused, 'clicks for the earlier page to be refused');
                expect(clicks).not.toContain('plain');
                clicks.length = 0;
                const after = await frameOf(stream);
                expect(after.url).toBe(`${site.url.origin}${url.endsWith('/same') ? '/same' : '/plain'}`);
                expect(after.data.length).toBeLessThan(20_000);
                expect(clicks).toEqual([]);
                await stream.control({ action: 'click', sessionId, x: 0.5, y: 0.5 }, after.revision);
                await waitFor(() => clicks.length, 'a click on the page shown');
                expect(clicks.splice(0)).toEqual(['plain']);
            }
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    30_000
);

test.skipIf(!hasChromium)(
    'a page that is slow to paint and a still page with skipped frames both arrive',
    async () => {
        const site = serve(
            '<script>const end = Date.now() + 2500; while (Date.now() < end);</script><body>Slow</body>'
        );
        const { browser, sessionId, request, subscribe } = session();
        const signal = new AbortController().signal;
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            const stream = await subscribe();
            expect((await frameOf(stream)).url).toStartWith(site.url.origin);
            // The page stays still, so this has one frame to send and may not skip it.
            const skipping = await browser.subscribe(LOCAL_OWNER_ACTOR, 'fixture', sessionId, signal, {
                everyNthFrame: 4,
            });
            expect((await frameOf(skipping)).url).toStartWith(site.url.origin);
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

test.skipIf(!hasChromium)(
    'dialogs are dismissed without stopping the page',
    async () => {
        const reports: Record<string, unknown>[] = [];
        const site = serve(
            `<script>onbeforeunload = event => event.preventDefault(); alert(1);
            fetch('/report', { method: 'POST', body: JSON.stringify({ confirm: confirm('?'), prompt: prompt('?', 'x') }) });
            </script>${REPORT_CLICKS}`,
            reports
        );
        const { browser, sessionId, request, subscribe } = session();
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            await waitFor(() => reports.length, 'the page to pass its dialogs');
            expect(reports[0]).toEqual({ confirm: false, prompt: null });
            const stream = await subscribe();
            const frame = await frameOf(stream);
            // Only a page that was used can object to leaving.
            await stream.control({ action: 'click', sessionId, x: 0.5, y: 0.5 }, frame.revision);
            await stream.control({ action: 'open', sessionId, url: `${site.url.origin}/next` });
            await frameOf(stream, ({ url }) => url.endsWith('/next'));
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

const viewports = [
    { name: 'narrow fitted Auto', viewport: null, autoSize: { width: 320, height: 602 }, meta: true, width: 320 },
    { name: 'wide fitted Auto', viewport: null, autoSize: { width: 1400, height: 900 }, meta: true, width: 1400 },
    // The page scrolls, so the image is wider than the layout by the scrollbar.
    { name: 'Auto with a scrollbar', viewport: null, meta: true, width: 800 },
    {
        name: 'a fractional pixel ratio',
        viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true },
        meta: true,
        width: 412,
    },
    {
        name: 'mobile without viewport meta',
        viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
        meta: false,
        width: 980,
    },
    {
        name: 'large desktop',
        viewport: { width: 3840, height: 2160, deviceScaleFactor: 1.5, mobile: false },
        meta: true,
        width: 3840,
    },
];

test.skipIf(!hasChromium).each(viewports)(
    'a still page is sent again and input matches the image with $name',
    async item => {
        const { viewport, meta, width } = item;
        const autoSize = 'autoSize' in item ? item.autoSize : undefined;
        const reports: Record<string, unknown>[] = [];
        const site = serve(
            `${meta ? '<meta name="viewport" content="width=device-width,initial-scale=1">' : ''}
            <body style="margin:0;height:9000px">${REPORT_CLICKS}</body>`,
            reports
        );
        const { browser, sessionId, request, subscribe } = session();
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            const stream = await subscribe();
            const before = await frameOf(stream);
            await stream.control({ action: 'viewport', sessionId, viewport, ...(autoSize && { autoSize }) });
            await expect(
                stream.control({ action: 'click', sessionId, x: 0.5, y: 0.5 }, before.revision)
            ).rejects.toMatchObject({ code: 'conflict' });
            const resized = await frameOf(stream);
            expect(resized.revision).toBeGreaterThan(before.revision);
            expect(resized.controls.viewport).toEqual(viewport);
            // A page's own viewport applies from its next load.
            await stream.control({ action: 'reload', sessionId });
            const frame = await frameOf(stream, ({ crop }) => Math.abs(crop.width - width) <= 1);
            expect(frame.data.length).toBeLessThan(1024 * 1024);
            await waitFor(async () => {
                await stream.control({ action: 'click', sessionId, x: 0.75, y: 0.5 }, frame.revision);
                return reports.length;
            }, 'click on the reloaded page');
            expect(Math.abs(Number(reports[0].x) - width * 0.75)).toBeLessThanOrEqual(1);
            expect(Math.abs(Number(reports[0].y) - frame.crop.height * 0.5)).toBeLessThanOrEqual(1);
            expect(reports[0].dpr).toBe(viewport?.deviceScaleFactor ?? 1);
            await stream.control({ action: 'scroll', sessionId, x: 0.5, y: 0.5, deltaY: 400 }, frame.revision);
            const scrolled = await frameOf(stream, ({ crop }) => crop.y > 0);
            expect(scrolled.revision).toBe(frame.revision);
            // The older clients' snapshots resize the page for a moment. Those frames must not reach the stream.
            const widths = new Set<number>();
            const watching = (async () => {
                for await (const { crop } of stream) widths.add(crop.width);
            })();
            for (let index = 0; index < 5; index++) {
                const snapshot = await request({ action: 'frame', sessionId });
                expect(snapshot.frame?.jpeg).toBeString();
                await stream.control({ action: 'scroll', sessionId, x: 0.5, y: 0.5, deltaY: 100 }, frame.revision);
                await Bun.sleep(50);
            }
            await waitFor(() => widths.size, 'a frame after the snapshots');
            stream.close();
            await watching;
            expect([...widths]).toEqual([frame.crop.width]);
            // An older HTTP client selecting Auto still restores its original default content size.
            await request({ action: 'viewport', sessionId, viewport: null });
            const legacyAuto = await subscribe();
            expect((await frameOf(legacyAuto)).crop).toMatchObject({ width: 800, height: 600 });
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

test.skipIf(!hasChromium)(
    'a stream ends with its viewer or session and leaves the page for the next viewer',
    async () => {
        const reports: Record<string, unknown>[] = [];
        const site = serve(
            `<body><script>let count = 0; setInterval(() => document.title = document.body.textContent = ++count, 20);</script>${REPORT_CLICKS}`,
            reports
        );
        const { browser, sessionId, request, subscribe } = session();
        const signal = new AbortController().signal;
        try {
            await expect(subscribe()).rejects.toMatchObject({ code: 'unavailable' });
            await request({ action: 'open', sessionId, url: site.url.origin });
            const member = memberActor('fixture-backend', 'fixture-member', new Set(['fixture']));
            await expect(browser.subscribe(member, 'fixture', sessionId, signal)).rejects.toMatchObject({
                code: 'unavailable',
            });
            await expect(browser.subscribe(LOCAL_OWNER_ACTOR, 'other', sessionId, signal)).rejects.toMatchObject({
                code: 'unavailable',
            });

            // Revoked with a frame waiting and an action queued behind a navigation: neither happens.
            const access = new AbortController();
            const revoked = await subscribe(access.signal);
            const seen = await frameOf(revoked);
            await Bun.sleep(200);
            const queued = Promise.allSettled([
                revoked.control({ action: 'reload', sessionId }),
                revoked.control({ action: 'click', sessionId, x: 0.5, y: 0.5 }, seen.revision),
            ]);
            access.abort();
            expect(await revoked.next()).toEqual({ done: true, value: undefined });
            expect((await queued)[1]).toMatchObject({ status: 'rejected', reason: { code: 'unavailable' } });
            await expect(revoked.control({ action: 'reload', sessionId })).rejects.toMatchObject({
                code: 'unavailable',
            });

            // Attaching again replaces the earlier viewer.
            const second = await subscribe();
            const third = await subscribe();
            expect(await second.next()).toEqual({ done: true, value: undefined });
            const resumed = await frameOf(third);
            expect(resumed.url).toStartWith(site.url.origin);
            expect(reports).toEqual([]);

            // Capture stops while nobody watches: the sequence does not advance with the page.
            third.close();
            await Bun.sleep(500);
            const fourth = await subscribe();
            expect((await frameOf(fourth)).sequence - resumed.sequence).toBeLessThan(8);

            let ended = false;
            const draining = (async () => {
                while (!(await fourth.next()).done);
                ended = true;
            })();
            await request({ action: 'close', sessionId });
            await draining;
            expect(ended).toBe(true);
            await expect(subscribe()).rejects.toMatchObject({ code: 'unavailable' });
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

test.skipIf(!hasChromium)(
    'a waiting viewer keeps a still page open and one that stops reading does not',
    async () => {
        const site = serve('<body>Still</body>');
        const { browser, sessionId, request, subscribe } = session({ idleMs: 400 });
        try {
            await request({ action: 'open', sessionId, url: site.url.origin });
            const stream = await subscribe();
            let settled = false;
            const reading = (async () => {
                while (!(await stream.next()).done);
                settled = true;
            })();
            await Bun.sleep(1300);
            expect(settled).toBe(false);
            // Leaving starts the idle time over, so the page is still there to attach to.
            stream.close();
            await reading;
            await Bun.sleep(200);
            const stalled = await subscribe();
            await frameOf(stalled);
            await waitFor(() => stalled.closed, 'the idle session to close');
            await expect(subscribe()).rejects.toMatchObject({ code: 'unavailable' });
        } finally {
            await browser.stop();
            site.stop(true);
        }
    },
    20_000
);

test.skipIf(!isLinux)('optional favicon timeout leaves frames and trusted controls usable', async () => {
    const f = await shown();
    try {
        f.fake.held.add('Page.createIsolatedWorld');
        const count = f.fake.count('Page.createIsolatedWorld');
        const viewer = await f.subscribe();
        await f.fake.received('Page.createIsolatedWorld', count + 1);
        await new Promise(resolve => setTimeout(resolve, 1700));
        f.fake.frame('after icon timeout');
        const frame = await frameOf(viewer);
        expect(frame.favicon).toBeUndefined();
        expect(frame.data.toString()).toBe('after icon timeout');
        await f.click(viewer, frame.revision);
        expect(f.fake.exited()).toBe(false);
        // A late response belongs only to the canceled optional command.
        f.fake.release('Page.createIsolatedWorld');
        await f.click(viewer, frame.revision);
        expect(f.fake.count(CLICK)).toBeGreaterThan(0);
    } finally {
        await f.stop();
    }
});

test.skipIf(!isLinux)('favicon metadata belongs to the current document and attached viewer', async () => {
    const f = await shown();
    try {
        f.fake.results['Page.createIsolatedWorld'] = { executionContextId: 3 };
        const icon =
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAO0lEQVR4AezXwQkAMAgDwOJ03afTdhodwacgF8g/3C/x383JxhmOAQQIECBAgAABAgQIECBAYL9Ad74LAAD//9KeXXIAAAAGSURBVAMA91NSoep1eTEAAAAASUVORK5CYII=';
        f.fake.results['Runtime.evaluate'] = { result: { value: { src: icon } } };
        const evaluations = f.fake.count('Runtime.evaluate');
        const viewer = await f.subscribe();
        await f.fake.received('Runtime.evaluate', evaluations + 1);
        await new Promise(resolve => setTimeout(resolve, 30));
        f.fake.frame('icon');
        expect((await frameOf(viewer)).favicon).toBe(icon);
        f.fake.held.add('Runtime.evaluate');
        const nextEvaluations = f.fake.count('Runtime.evaluate');
        const replacement = await f.subscribe();
        await f.fake.received('Runtime.evaluate', nextEvaluations + 1);
        f.fake.navigated('http://localhost/other');
        f.fake.results[HISTORY] = { currentIndex: 0, entries: [{ id: 1, url: 'http://localhost/other' }] };
        f.fake.release('Runtime.evaluate');
        await new Promise(resolve => setTimeout(resolve, 80));
        f.fake.frame('new document');
        const next = await frameOf(replacement);
        expect(next.url).toBe('http://localhost/other');
        expect(next.favicon).toBeUndefined();
        expect(viewer.closed).toBe(true);
    } finally {
        await f.stop();
    }
});

test.skipIf(!hasChromium)(
    'a device icon arrives asynchronously and an icon timeout leaves pointer navigation usable',
    async () => {
        const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAO0lEQVR4AezXwQkAMAgDwOJ03afTdhodwacgF8g/3C/x383JxhmOAQQIECBAgAABAgQIECBAYL9Ad74LAAD//9KeXXIAAAAGSURBVAMA91NSoep1eTEAAAAASUVORK5CYII=',
            'base64'
        );
        let slowRequested = false;
        const site = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                const path = new URL(request.url).pathname;
                if (path === '/icon.png') return new Response(png, { headers: { 'content-type': 'image/png' } });
                if (path === '/slow.png') {
                    slowRequested = true;
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    return new Response(png, { headers: { 'content-type': 'image/png' } });
                }
                return new Response(
                    `<link rel="icon" href="${path === '/slow' ? '/slow.png' : path === '/missing' ? '/none' : '/icon.png'}"><a style="position:fixed;inset:0" href="/missing">next</a>`,
                    { headers: { 'content-type': 'text/html; charset=utf-8' } }
                );
            },
        });
        const f = session();
        try {
            await f.request({ action: 'open', sessionId: f.sessionId, url: site.url.href });
            const viewer = await f.subscribe();
            expect((await frameOf(viewer, frame => !!frame.favicon)).favicon).toMatch(/^data:image\/png;base64,/);
            await viewer.control({ action: 'open', sessionId: f.sessionId, url: `${site.url.origin}/slow` });
            const slow = await frameOf(viewer, frame => frame.url.endsWith('/slow'));
            await waitFor(() => slowRequested, 'slow icon request');
            await new Promise(resolve => setTimeout(resolve, 700));
            expect(viewer.closed).toBe(false);
            await viewer.control({ action: 'click', sessionId: f.sessionId, x: 0.5, y: 0.5 }, slow.revision);
            expect((await frameOf(viewer, frame => frame.url.endsWith('/missing'))).favicon).toBeUndefined();
        } finally {
            await f.browser.stop();
            site.stop(true);
        }
    },
    20000
);
