import { afterAll, expect, test } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR, terminalTokenProtocol } from '@clowdy/protocol';

import { BrowserControl } from '../../desktop/src/main/browser/browserControl';
import { BrowserRepl } from '../src/browser/repl';
import { cleanTempDirs, GateEngine, gateEngines, startHarness, waitFor } from './helpers';

import type { BrowserActionRequest, Chat, StreamItem } from '@clowdy/protocol';

afterAll(cleanTempDirs);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const hello = { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] };

type Harness = Awaited<ReturnType<typeof startHarness>>;

/** The desktop's side of the socket: what the daemon asked for, and a way to answer it. */
async function connectDesktop(h: Harness, greeting?: object) {
    const socket = new WebSocket(h.url.replace('http:', 'ws:') + '/v1/browser/control', [
        'clowdy.browser.v1',
        terminalTokenProtocol(h.config.token),
    ]);
    await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error('Browser socket refused'));
    });
    const requests: BrowserActionRequest[] = [];
    socket.onmessage = event => {
        const message = JSON.parse(String(event.data));
        if (message.type === 'action') requests.push(message);
    };
    if (greeting) socket.send(JSON.stringify(greeting));
    const answer = (request: BrowserActionRequest, body: object) =>
        socket.send(JSON.stringify({ type: 'result', leaseId: request.leaseId, actionId: request.actionId, ...body }));
    return { socket, requests, answer };
}

/**
 * The hello has no answer to wait for, and until the daemon has read it a request is refused before anything is sent. A request that is already
 * cancelled is refused for a reason of its own once it has, so it says when that was without sending anything.
 */
async function greeted(h: Harness, owner: { runId: string; chatId: string }) {
    for (let attempt = 0; attempt < 100; attempt++) {
        const failure = await h.daemon.services.browser.open(owner, 'https://example.test/', AbortSignal.abort()).then(
            () => '',
            (error: Error) => error.message
        );
        if (failure === 'Browser action was cancelled') return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('The daemon did not read the hello');
}

async function startedRun(h: Harness, text: string, projectId = h.openRepo().id) {
    const chat = (h.ok('chat.create', { projectId }) as { chat: Chat }).chat;
    const runId = (h.ok('chat.send', { chatId: chat.id, text }) as { runId: string }).runId;
    await waitFor(() => h.run(runId).status === 'running', 'turn');
    return { owner: { runId, chatId: chat.id }, runId };
}

const toolRows = async (h: Harness, runId: string) =>
    ((await (await h.fetch(`/v1/runs/${runId}/items`)).json()) as StreamItem[]).flatMap(item =>
        item.body.kind === 'tool' ? [item.body] : []
    );

test('authenticated desktop actions return a capture without creating a direct broker history row', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const project = h.openRepo();
        const { owner, runId } = await startedRun(h, 'test', project.id);
        const desktop = await connectDesktop(h, hello);
        await greeted(h, owner);
        const broker = h.daemon.services.browser;
        const opening = broker.open(owner, 'https://example.test/', new AbortController().signal);
        await waitFor(() => desktop.requests.length === 1, 'open request');
        desktop.answer(desktop.requests[0], {
            result: {
                url: 'https://example.test/',
                title: 'Example',
                generation: 1,
                uiImage: { mimeType: 'image/png', data: png },
            },
        });
        const opened = await opening;
        const rows = await toolRows(h, runId);
        expect({
            url: opened.result.url,
            space: desktop.requests[0].spaceId,
            lease: typeof opened.leaseId,
            image: opened.result.uiImage?.mimeType,
            rows: rows.map(row => row.name),
        }).toEqual({
            url: 'https://example.test/',
            space: project.id,
            lease: 'string',
            image: 'image/png',
            rows: [],
        });
        desktop.socket.close();
    } finally {
        await h.stop();
    }
});

test('another run cannot act on a lease, and a failed action leaves no row', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const project = h.openRepo();
        const first = await startedRun(h, 'first', project.id);
        const second = await startedRun(h, 'second', project.id);
        const desktop = await connectDesktop(h, hello);
        const broker = h.daemon.services.browser;
        await greeted(h, first.owner);
        const opening = broker.open(first.owner, 'https://example.test/', new AbortController().signal);
        await waitFor(() => desktop.requests.length === 1, 'open request');
        desktop.answer(desktop.requests[0], {
            result: { url: 'https://example.test/', title: 'Example', generation: 1 },
        });
        const { leaseId } = await opening;
        await expect(
            broker.action(second.owner, leaseId, { type: 'observe' }, new AbortController().signal)
        ).rejects.toThrow('unavailable');
        const failing = broker.action(
            first.owner,
            leaseId,
            { type: 'click', target: { ref: 9 } },
            new AbortController().signal
        );
        await waitFor(() => desktop.requests.length === 2, 'click request');
        desktop.answer(desktop.requests[1], { error: BROWSER_ERROR.staleRef(9) });
        await expect(failing).rejects.toThrow(BROWSER_ERROR.staleRef(9));
        expect((await toolRows(h, first.runId)).map(row => row.name)).toEqual([]);
        desktop.socket.close();
    } finally {
        await h.stop();
    }
});

test('browser socket rejects missing credentials and any web origin', async () => {
    const h = await startHarness();
    try {
        const endpoint = `${h.url}/v1/browser/control`;
        expect((await fetch(endpoint)).status).toBe(401);
        expect(
            (await fetch(endpoint, { headers: { authorization: `Bearer ${h.config.token}`, origin: 'app://clowdy' } }))
                .status
        ).toBe(403);
    } finally {
        await h.stop();
    }
});

test('a desktop that has not said hello is refused and sent nothing', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const { owner } = await startedRun(h, 'old desktop');
        const desktop = await connectDesktop(h);
        const broker = h.daemon.services.browser;
        await expect(broker.open(owner, 'https://example.test/', new AbortController().signal)).rejects.toThrow(
            BROWSER_ERROR.updateRequired
        );
        expect(desktop.requests).toEqual([]);
        desktop.socket.close();
    } finally {
        await h.stop();
    }
});

test('a message outside the contract closes the desktop connection', async () => {
    const h = await startHarness();
    try {
        const desktop = await connectDesktop(h);
        const closed = new Promise<number>(resolve => {
            desktop.socket.onclose = event => resolve(event.code);
        });
        desktop.socket.send(JSON.stringify({ type: 'takeover', leaseId: 'l' }));
        expect(await closed).toBe(1008);
    } finally {
        await h.stop();
    }
});

test('ending a run ends its pending browser action and drops a late reply', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const { owner, runId } = await startedRun(h, 'end browser run');
        const desktop = await connectDesktop(h, hello);
        const broker = h.daemon.services.browser;
        await greeted(h, owner);
        const pending = broker.open(owner, 'https://example.test/', new AbortController().signal);
        await waitFor(() => desktop.requests.length === 1, 'browser request');
        engine.release('end browser run');
        await expect(pending).rejects.toThrow();
        desktop.answer(desktop.requests[0], {
            result: {
                url: 'https://example.test/',
                title: 'Example',
                generation: 1,
                uiImage: { mimeType: 'image/png', data: png },
            },
        });
        await waitFor(() => h.run(runId).status === 'succeeded', 'run completion');
        expect(await toolRows(h, runId)).toEqual([]);
        desktop.socket.close();
    } finally {
        await h.stop();
    }
});

/** The desktop's own control, the class its main process runs, on the daemon's real socket: no Electron and no page. */
async function withDesktopControl(
    remote: boolean,
    body: (h: Harness, owner: { runId: string; chatId: string }) => Promise<void>
) {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    const control = new BrowserControl();
    try {
        const { owner } = await startedRun(h, 'desktop control');
        control.setDaemon({ url: h.url, token: h.config.token }, remote);
        await greeted(h, owner);
        await body(h, owner);
    } finally {
        control.close();
        await h.stop();
    }
}

test('a remote environment is refused before a page is opened', async () => {
    let requests = 0;
    const page = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
            requests++;
            return new Response('Synthetic page');
        },
    });
    try {
        await withDesktopControl(true, async (h, owner) => {
            const opening = h.daemon.services.browser.open(
                owner,
                `http://127.0.0.1:${page.port}/`,
                new AbortController().signal
            );
            await expect(opening).rejects.toThrow(BROWSER_ERROR.remoteUnavailable);
            expect(requests).toBe(0);
        });
    } finally {
        page.stop(true);
    }
});

test('the desktop answers a local action it has not built with unsupported until the control exists', async () => {
    await withDesktopControl(false, async (h, owner) => {
        const opening = h.daemon.services.browser.open(owner, 'https://example.test/', new AbortController().signal);
        await expect(opening).rejects.toThrow(BROWSER_ERROR.unsupported);
    });
});

test('a browser script drives the authenticated desktop socket and receives its diff', async () => {
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: gateEngines(engine) });
    try {
        const { owner } = await startedRun(h, 'test');
        const desktop = await connectDesktop(h, hello);
        await greeted(h, owner);
        const repl = new BrowserRepl(h.daemon.services.browser, owner);
        const result = repl.execute(
            'await tab.attachSelected(); await tab.click(7); log("clicked");',
            AbortSignal.timeout(10000)
        );
        await waitFor(() => desktop.requests.length === 1, 'attach request');
        expect(desktop.requests[0].action).toMatchObject({ type: 'open', attachSelected: true });
        desktop.answer(desktop.requests[0], {
            result: { url: 'file:///user-selected.html', title: 'Local', generation: 1 },
        });
        const context = {
            generation: '00000000-0000-4000-8000-000000000001',
            top: { kind: 'local-file', generation: '00000000-0000-4000-8000-000000000002' },
            frames: [],
            complete: false,
        };
        await waitFor(() => desktop.requests.length === 2, 'context before click');
        expect(desktop.requests[1].action.type).toBe('context');
        desktop.answer(desktop.requests[1], { result: context });
        await waitFor(() => desktop.requests.length === 3, 'click request');
        expect(desktop.requests[2].action).toEqual({ type: 'click', target: { ref: 7 } });
        desktop.answer(desktop.requests[2], {
            result: { url: 'file:///user-selected.html', title: 'Local', generation: 1 },
        });
        await waitFor(() => desktop.requests.length === 4, 'context before observation');
        expect(desktop.requests[3].action.type).toBe('context');
        desktop.answer(desktop.requests[3], { result: context });
        await waitFor(() => desktop.requests.length === 5, 'observation request');
        desktop.answer(desktop.requests[4], {
            result: { url: 'file:///user-selected.html', title: 'Local', generation: 1, text: '+ 8 button "Saved"' },
        });
        await waitFor(() => desktop.requests.length === 6, 'context before capture');
        expect(desktop.requests[5].action.type).toBe('context');
        desktop.answer(desktop.requests[5], { result: context });
        await waitFor(() => desktop.requests.length === 7, 'capture request');
        expect(desktop.requests[6].action.type).toBe('screenshot');
        desktop.answer(desktop.requests[6], {
            result: {
                url: 'file:///user-selected.html',
                title: 'Local',
                generation: 1,
                image: { mimeType: 'image/png', data: png },
            },
        });
        expect((await result).text).toContain('+ 8 button "Saved"');
        desktop.socket.close();
    } finally {
        await h.stop();
    }
});
