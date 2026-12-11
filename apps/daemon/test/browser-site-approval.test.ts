import { afterAll, expect, test } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR } from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { approveBrowserContext, BrowserRepl } from '../src/browser/repl';
import { listItems } from '../src/db/items';
import { appendItem } from '../src/domain/items';
import { cleanTempDirs, GateEngine, gateEngines, startHarness, waitFor } from './helpers';

import type { BrowserConnection } from '../src/browser/broker';

afterAll(cleanTempDirs);
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=';
const context = (origin: string) => ({
    generation: '00000000-0000-4000-8000-000000000001',
    top: origin.startsWith('file:')
        ? { kind: 'local-file', generation: '00000000-0000-4000-8000-000000000002' }
        : { kind: 'site', origin, generation: '00000000-0000-4000-8000-000000000002' },
    frames: [],
    complete: false,
});

test('the call title reaches opening, context and observation', async () => {
    const broker = new BrowserBroker();
    const requests: Array<{ type: string; title: string | undefined }> = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type === 'activity') {
                requests.push({ type: 'activity', title: message.callTitle });
                return;
            }
            if (message.type !== 'action') return;
            requests.push({ type: message.action.type, title: message.callTitle });
            queueMicrotask(() =>
                broker.reply(
                    connection,
                    message.leaseId,
                    message.actionId,
                    message.action.type === 'context'
                        ? {
                              generation: '00000000-0000-4000-8000-000000000001',
                              top: {
                                  kind: 'site',
                                  origin: 'https://a.test',
                                  generation: '00000000-0000-4000-8000-000000000002',
                              },
                              frames: [],
                              complete: false,
                          }
                        : { url: 'https://a.test/secret', title: 'Secret', generation: 1 }
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, { runId: 'run-1', chatId: 'chat-1' }, async () => true);
    await repl.execute('await tab.goto("https://a.test/")', new AbortController().signal, 'Open page');
    expect(requests).toEqual([
        { type: 'open', title: 'Open page' },
        { type: 'context', title: 'Open page' },
        { type: 'observe', title: 'Open page' },
        { type: 'context', title: 'Open page' },
        { type: 'screenshot', title: 'Open page' },
        { type: 'activity', title: undefined },
    ]);
    broker.disconnect(connection);
});

test('redirected content is withheld until the landed site is approved', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open https://a.test/' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const owner = { runId, chatId: chat.id };
        const broker = h.daemon.services.browser;
        let actionId = '';
        let leaseId = '';
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                actionId = message.actionId;
                leaseId = message.leaseId;
                queueMicrotask(() =>
                    broker.reply(connection, leaseId, actionId, {
                        url: 'https://b.test/',
                        title: 'Secret title',
                        generation: 1,
                        text: 'SECRET CONTENT',
                        uiImage: { mimeType: 'image/png', data: image },
                    })
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, (origin, signal) =>
            h.daemon.services.runs.approveSite(run, origin, signal)
        );
        const call = repl.execute('return await tab.goto("https://a.test/")', new AbortController().signal);
        const items = () => listItems(h.store.db, runId, 0).map(item => item.body);
        await waitFor(() => items().some(item => item.kind === 'approval' && item.state === 'open'), 'site approval');
        expect(JSON.stringify(items())).not.toContain('SECRET CONTENT');
        expect(broker.publishApproved({ runId: 'foreign', chatId: chat.id }, leaseId, actionId)).toBe(false);
        const approval = items().find(item => item.kind === 'approval' && item.state === 'open');
        if (!approval || approval.kind !== 'approval') throw new Error('No approval');
        expect(approval.subject).toEqual({ kind: 'site', origin: 'https://b.test' });
        h.daemon.services.runs.decide(runId, approval.approvalId, 'reject');
        await expect(call).rejects.toThrow('Site access was denied');
        expect(JSON.stringify(items())).not.toContain('SECRET CONTENT');
        expect(broker.publishApproved(owner, leaseId, actionId)).toBe(false);
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('site settings are authenticated and change subsequent decisions', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Visit https://named.test:8443/path' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const service = h.daemon.services.runs;
        const settings = (await (await h.fetch('/v1/browser-settings')).json()) as {
            siteAccess: string;
            revision: string;
        };
        expect(settings.siteAccess).toBe('ask');
        expect(await service.approveSite(run, 'https://named.test:8443', new AbortController().signal)).toBe(true);
        expect(await service.approveSite(run, 'http://127.0.0.1:4000', new AbortController().signal)).toBe(true);
        expect(await service.approveSite(run, 'http://[::ffff:7f00:1]:4000', new AbortController().signal)).toBe(true);
        const forbidden = await fetch(`${h.url}/v1/browser-settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ siteAccess: 'allow', revision: settings.revision }),
        });
        expect(forbidden.status).toBe(401);
        const changed = await h.fetch('/v1/browser-settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ siteAccess: 'allow', revision: settings.revision }),
        });
        const saved = (await changed.json()) as { siteAccess: string; revision: string };
        expect(saved.siteAccess).toBe('allow');
        expect(await service.approveSite(run, 'https://other.test', new AbortController().signal)).toBe(true);
        await h.fetch('/v1/browser-settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ siteAccess: 'ask', revision: saved.revision }),
        });
        appendItem(h.store, runId, { kind: 'assistant', text: 'https://named.test', done: true });
        appendItem(h.store, runId, {
            kind: 'user',
            text: 'https://named.test',
            from: { kind: 'chat', chatId: 'other-chat', title: 'Other chat' },
        });
        const pending = service.approveSite(run, 'https://named.test', new AbortController().signal);
        const approvals = () =>
            listItems(h.store.db, runId, 0).flatMap(item =>
                item.body.kind === 'approval' && item.body.state === 'open' ? [item.body] : []
            );
        await waitFor(() => approvals().length === 1, 'approval for different origin');
        expect(approvals()[0]!.subject).toEqual({ kind: 'site', origin: 'https://named.test' });
        service.decide(runId, approvals()[0]!.approvalId, 'reject');
        expect(await pending).toBe(false);
        const remote = service.approveSite(run, 'http://[::ffff:8000:1]', new AbortController().signal);
        await waitFor(() => approvals().length === 1, 'non-loopback mapped IPv6 approval');
        expect(approvals()[0]!.subject).toEqual({ kind: 'site', origin: 'http://[::ffff:8000:1]' });
        service.decide(runId, approvals()[0]!.approvalId, 'reject');
        expect(await remote).toBe(false);
    } finally {
        await h.stop();
    }
});

test('a page named only in the visible browser note is not a site the person named', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', {
            chatId: chat.id,
            text: 'Summarise this page',
            browserContext: { url: 'https://seen.test/account', title: 'Account' },
        });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const service = h.daemon.services.runs;
        const approvals = () =>
            listItems(h.store.db, runId, 0).flatMap(item =>
                item.body.kind === 'approval' && item.body.state === 'open' ? [item.body] : []
            );
        const pending = service.approveSite(run, 'https://seen.test', new AbortController().signal);
        await waitFor(() => approvals().length === 1, 'approval for a site only the note names');
        expect(approvals()[0]!.subject).toEqual({ kind: 'site', origin: 'https://seen.test' });
        service.decide(runId, approvals()[0]!.approvalId, 'reject');
        expect(await pending).toBe(false);
    } finally {
        await h.stop();
    }
});

test('once approvals do not grant concurrent requests or another chat', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Visit a site' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const service = h.daemon.services.runs;
        const open = () =>
            listItems(h.store.db, runId, 0).flatMap(item =>
                item.body.kind === 'approval' && item.body.state === 'open' ? [item.body] : []
            );
        const one = service.approveSite(run, 'https://site.test', new AbortController().signal);
        const two = service.approveSite(run, 'https://site.test', new AbortController().signal);
        await waitFor(() => open().length === 1, 'first approval');
        service.decide(runId, open()[0]!.approvalId, 'allow_once');
        expect(await one).toBe(true);
        await waitFor(() => open().length === 1, 'second approval');
        service.decide(runId, open()[0]!.approvalId, 'allow_always');
        expect(await two).toBe(true);
        expect(await service.approveSite(run, 'https://site.test', new AbortController().signal)).toBe(true);
        const other = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const otherId = h.ok('chat.send', { chatId: other.id, text: 'Visit a site' }).runId;
        await waitFor(() => h.run(otherId).status === 'running', 'other run');
        const abort = new AbortController();
        const request = service.approveSite(h.run(otherId), 'https://site.test', abort.signal);
        await waitFor(
            () =>
                listItems(h.store.db, otherId, 0).some(
                    item => item.body.kind === 'approval' && item.body.state === 'open'
                ),
            'other chat approval'
        );
        abort.abort();
        expect(await request).toBe(false);
    } finally {
        await h.stop();
    }
});

test.each(['allow_once', 'cancel'] as const)('redirect result is published only after approval: %s', async decision => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open https://a.test/' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const owner = { runId, chatId: chat.id };
        const broker = h.daemon.services.browser;
        const requests: { actionId: string; leaseId: string }[] = [];
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                requests.push(message);
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        message.action.type === 'context'
                            ? context('https://b.test')
                            : {
                                  url: 'https://b.test/',
                                  title: 'B',
                                  generation: 1,
                                  text: 'PRIVATE B',
                                  uiImage: { mimeType: 'image/png', data: image },
                              }
                    )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, (origin, signal) =>
            h.daemon.services.runs.approveSite(run, origin, signal)
        );
        const abort = new AbortController();
        const call = repl.execute('return await tab.goto("https://a.test/")', abort.signal);
        const items = () => listItems(h.store.db, runId, 0).map(item => item.body);
        await waitFor(() => items().some(item => item.kind === 'approval' && item.state === 'open'), 'site approval');
        expect(JSON.stringify(items())).not.toContain('PRIVATE B');
        const approval = items().find(item => item.kind === 'approval' && item.state === 'open');
        if (!approval || approval.kind !== 'approval') throw new Error('No approval');
        if (decision === 'cancel') {
            abort.abort();
            await expect(call).rejects.toThrow();
            expect(JSON.stringify(items())).not.toContain('PRIVATE B');
            expect(broker.publishApproved(owner, requests[0]!.leaseId, requests[0]!.actionId)).toBe(false);
        } else {
            h.daemon.services.runs.decide(runId, approval.approvalId, decision);
            expect((await call).text).toContain('PRIVATE B');
            expect(items().some(item => item.kind === 'tool' && item.output === 'PRIVATE B')).toBe(false);
            expect(broker.publishApproved(owner, requests[0]!.leaseId, requests[0]!.actionId)).toBe(false);
        }
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('a failed action cannot leak its error or allow further access to an unknown destination', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open https://a.test/' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const owner = { runId, chatId: chat.id };
        const broker = h.daemon.services.browser;
        const requests: string[] = [];
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                requests.push(message.action.type);
                queueMicrotask(() =>
                    message.action.type === 'click'
                        ? broker.reply(
                              connection,
                              message.leaseId,
                              message.actionId,
                              undefined,
                              'SECRET FROM UNAPPROVED SITE'
                          )
                        : broker.reply(
                              connection,
                              message.leaseId,
                              message.actionId,
                              message.action.type === 'context'
                                  ? context('https://a.test')
                                  : {
                                        url: requests.includes('click') ? 'https://b.test/' : 'https://a.test/',
                                        title: 'A',
                                        generation: 1,
                                        ...(requests.includes('click') && { text: 'SECRET FROM UNAPPROVED SITE' }),
                                    }
                          )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, (origin, signal) =>
            h.daemon.services.runs.approveSite(run, origin, signal)
        );
        await repl.execute('await tab.goto("https://a.test/"); await tab.getAXState()', new AbortController().signal);
        const result = await repl.execute(
            'try { await tab.click(1) } catch (e) { log(String(e)) }; try { await tab.screenshot() } catch (e) { log(String(e)) }',
            new AbortController().signal
        );
        expect(result.text).not.toContain('SECRET FROM UNAPPROVED SITE');
        expect(requests).toEqual(['open', 'context', 'observe', 'context', 'screenshot', 'context', 'click']);
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('SECRET FROM UNAPPROVED SITE');
        await expect(repl.execute('return await tab.getAXState()', new AbortController().signal)).rejects.toThrow(
            'Read the current page accessibility state'
        );
        expect(requests).toEqual(['open', 'context', 'observe', 'context', 'screenshot', 'context', 'click']);
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('SECRET FROM UNAPPROVED SITE');
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('a selected file grants only that document, not another file reached by an action', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Use the selected file' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const owner = { runId, chatId: chat.id };
        const broker = h.daemon.services.browser;
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                const moved = message.action.type === 'click';
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        message.action.type === 'context'
                            ? context('file:///selected.html')
                            : {
                                  url: moved ? 'file:///private-other.html' : 'file:///selected.html',
                                  generation: moved ? 2 : 1,
                                  title: moved ? 'PRIVATE FILE' : 'Selected',
                                  text: moved ? 'PRIVATE FILE CONTENT' : 'Selected file',
                                  ...(moved && { uiImage: { mimeType: 'image/png', data: image } }),
                              }
                    )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, (origin, signal) =>
            h.daemon.services.runs.approveSite(run, origin, signal)
        );
        await repl.execute('await tab.attachSelected(); await tab.getAXState()', new AbortController().signal);
        await expect(repl.execute('return await tab.click(1)', new AbortController().signal)).rejects.toThrow(
            'Site access was denied'
        );
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('PRIVATE FILE');
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('every frame origin requires permission, and opaque and embedded local documents are refused', async () => {
    const context = {
        generation: '00000000-0000-4000-8000-000000000001',
        complete: true,
        top: { kind: 'site' as const, origin: 'https://a.test', generation: '00000000-0000-4000-8000-000000000002' },
        frames: [
            { kind: 'site' as const, origin: 'https://b.test', generation: '00000000-0000-4000-8000-000000000003' },
        ],
    };
    const seen: string[] = [];
    const allowA = async (origin: string) => {
        seen.push(origin);
        return origin === 'https://a.test';
    };
    expect(await approveBrowserContext(context, allowA)).toBe(false);
    expect(seen).toEqual(['https://a.test', 'https://b.test']);
    expect(
        await approveBrowserContext(
            { ...context, frames: [{ kind: 'opaque', generation: '00000000-0000-4000-8000-000000000004' }] },
            async () => true
        )
    ).toBe(false);
    expect(
        await approveBrowserContext(
            { ...context, frames: [{ kind: 'local-file', generation: '00000000-0000-4000-8000-000000000005' }] },
            async () => true
        )
    ).toBe(false);
});

test('a local top-level document must match the explicitly selected generation', async () => {
    const context = {
        generation: '00000000-0000-4000-8000-000000000001',
        complete: true,
        top: { kind: 'local-file' as const, generation: '00000000-0000-4000-8000-000000000006' },
        frames: [],
    };
    expect(await approveBrowserContext(context, async () => true, '00000000-0000-4000-8000-000000000006')).toBe(true);
    expect(await approveBrowserContext(context, async () => true, '00000000-0000-4000-8000-000000000007')).toBe(false);
});

test('an incomplete frame inventory cannot authorize a page even if its origin is allowed', async () => {
    const context = {
        generation: '00000000-0000-4000-8000-000000000001',
        complete: false,
        top: { kind: 'site' as const, origin: 'https://a.test', generation: '00000000-0000-4000-8000-000000000006' },
        frames: [],
    };
    let prompted = false;
    expect(
        await approveBrowserContext(context, async () => {
            prompted = true;
            return true;
        })
    ).toBe(false);
    expect(prompted).toBe(false);
});

test('an incomplete probe still permits approved top-level actions in the alpha', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open https://a.test/' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const broker = h.daemon.services.browser;
        const owner = { runId, chatId: chat.id };
        const requests: string[] = [];
        let leaseId = '';
        let openingId = '';
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                requests.push(message.action.type);
                leaseId = message.leaseId;
                if (message.action.type === 'open') openingId = message.actionId;
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        message.action.type === 'context'
                            ? {
                                  generation: '00000000-0000-4000-8000-000000000001',
                                  top: {
                                      kind: 'site',
                                      origin: 'https://b.test',
                                      generation: '00000000-0000-4000-8000-000000000002',
                                  },
                                  frames: [],
                                  complete: false,
                              }
                            : {
                                  url: 'https://b.test/private',
                                  title: 'PRIVATE TITLE',
                                  generation: 1,
                                  text: 'PRIVATE CONTENT',
                                  uiImage: { mimeType: 'image/png', data: image },
                              }
                    )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, async () => true);
        const first = repl.execute(
            'try { await tab.goto("https://a.test/") } catch (e) { log("PRIVATE LOG") }; await tab.click(1)',
            new AbortController().signal
        );
        await first;
        await repl.execute('await tab.click(1)', new AbortController().signal);
        expect(requests).toEqual([
            'open',
            'context',
            'click',
            'context',
            'observe',
            'context',
            'click',
            'context',
            'observe',
        ]);
        expect(broker.publishApproved(owner, leaseId, openingId)).toBe(false);
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('PRIVATE');
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('cancelling a pending context probe discards the opening and its content', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open https://a.test/' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const broker = h.daemon.services.browser;
        const owner = { runId, chatId: chat.id };
        let probing = false;
        const requests: string[] = [];
        let leaseId = '';
        let openingId = '';
        let probeId = '';
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                requests.push(message.action.type);
                if (message.action.type === 'context') {
                    if (probing) {
                        queueMicrotask(() =>
                            broker.reply(connection, message.leaseId, message.actionId, context('https://a.test'))
                        );
                        return;
                    }
                    probing = true;
                    probeId = message.actionId;
                    return;
                }
                leaseId = message.leaseId;
                openingId = message.actionId;
                queueMicrotask(() =>
                    broker.reply(connection, message.leaseId, message.actionId, {
                        url: 'https://a.test/private',
                        title: 'PRIVATE TITLE',
                        generation: 1,
                        text: 'PRIVATE CONTENT',
                        uiImage: { mimeType: 'image/png', data: image },
                    })
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, async () => true);
        const controller = new AbortController();
        const call = repl.execute('await tab.goto("https://a.test/")', controller.signal);
        await waitFor(() => probing, 'context probe');
        controller.abort();
        await expect(call).rejects.toThrow();
        expect(broker.valid(owner, leaseId)).toBe(false);
        broker.reply(connection, leaseId, probeId, {
            generation: '00000000-0000-4000-8000-000000000001',
            top: { kind: 'site', origin: 'https://a.test', generation: '00000000-0000-4000-8000-000000000002' },
            frames: [],
            complete: false,
        });
        expect(requests).toEqual(['open', 'context']);
        expect(broker.publishApproved(owner, leaseId, openingId)).toBe(false);
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('PRIVATE');
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain(image);
        const retry = await repl.execute('await tab.goto("https://a.test/")', new AbortController().signal);
        expect(retry.text).toContain('PRIVATE CONTENT');
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('a denied site is checked again on a later script', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open a site' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const broker = h.daemon.services.browser;
        const requests: string[] = [];
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                requests.push(message.action.type);
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        message.action.type === 'context'
                            ? context('https://a.test')
                            : { url: 'https://a.test/', title: 'Fixture', generation: 1, text: 'Opened' }
                    )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        let decisions = 0;
        const repl = new BrowserRepl(broker, { runId, chatId: chat.id }, async () => ++decisions > 1);
        await expect(
            repl.execute(
                'try { await tab.goto("https://a.test/") } catch (e) { log("should not escape") }',
                new AbortController().signal
            )
        ).rejects.toThrow('Site access was denied');
        expect(requests).toEqual([]);
        const retry = await repl.execute('await tab.goto("https://a.test/")', new AbortController().signal);
        expect(retry.text).toContain('Opened');
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test.each(['malformed', 'claimed complete', 'failure'] as const)(
    'a %s probe fails closed without exposing staged data',
    async probe => {
        const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
        try {
            const project = h.openRepo();
            const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open https://a.test/' });
            await waitFor(() => h.run(runId).status === 'running', 'run');
            const broker = h.daemon.services.browser;
            const owner = { runId, chatId: chat.id };
            const requests: string[] = [];
            let leaseId = '';
            let openingId = '';
            const connection: BrowserConnection = {
                send(message) {
                    if (message.type !== 'action') return;
                    requests.push(message.action.type);
                    if (message.action.type === 'open') {
                        leaseId = message.leaseId;
                        openingId = message.actionId;
                        queueMicrotask(() =>
                            broker.reply(connection, leaseId, openingId, {
                                url: 'https://a.test/private',
                                title: 'PRIVATE TITLE',
                                generation: 1,
                                text: 'PRIVATE CONTENT',
                                uiImage: { mimeType: 'image/png', data: image },
                            })
                        );
                    } else {
                        queueMicrotask(() =>
                            broker.reply(
                                connection,
                                message.leaseId,
                                message.actionId,
                                probe === 'malformed'
                                    ? { title: 'PRIVATE CONTENT' }
                                    : {
                                          generation: '00000000-0000-4000-8000-000000000001',
                                          top: {
                                              kind: 'site',
                                              origin: 'https://a.test',
                                              generation: '00000000-0000-4000-8000-000000000002',
                                          },
                                          frames: [],
                                          complete: true,
                                      },
                                probe === 'failure' ? 'PRIVATE ERROR' : undefined
                            )
                        );
                    }
                },
                close() {},
            };
            broker.connect(connection);
            broker.hello(connection, {
                type: 'hello',
                version: BROWSER_CONTRACT_VERSION,
                actions: [...BROWSER_ACTION_TYPES],
            });
            const repl = new BrowserRepl(broker, owner, async () => true);
            const call = repl.execute('await tab.goto("https://a.test/")', new AbortController().signal);
            await expect(call).rejects.toThrow(
                probe === 'failure' ? 'Browser action failed' : 'Invalid browser context'
            );
            expect(requests).toEqual(['open', 'context']);
            expect(broker.publishApproved(owner, leaseId, openingId)).toBe(false);
            expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('PRIVATE');
            expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain(image);
            broker.disconnect(connection);
        } finally {
            await h.stop();
        }
    }
);

test.each(['hidden', 'paused'] as const)(
    'a %s context probe withholds the opening and permits a fresh attempt',
    async state => {
        const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
        try {
            const project = h.openRepo();
            const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open a site' });
            await waitFor(() => h.run(runId).status === 'running', 'run');
            const broker = h.daemon.services.browser;
            const owner = { runId, chatId: chat.id };
            const requests: string[] = [];
            const openings: Array<{ leaseId: string; actionId: string }> = [];
            let first = true;
            const connection: BrowserConnection = {
                send(message) {
                    if (message.type !== 'action') return;
                    requests.push(message.action.type);
                    if (['open', 'navigate', 'observe'].includes(message.action.type)) {
                        if (message.action.type !== 'observe')
                            openings.push({ leaseId: message.leaseId, actionId: message.actionId });
                        queueMicrotask(() =>
                            broker.reply(connection, message.leaseId, message.actionId, {
                                url: 'https://b.test/private',
                                title: 'PRIVATE TITLE',
                                generation: 1,
                                text: 'PRIVATE CONTENT',
                                uiImage: { mimeType: 'image/png', data: image },
                            })
                        );
                    } else if (first) {
                        first = false;
                        queueMicrotask(() => {
                            if (state === 'paused') broker.state(connection, message.leaseId, 'paused');
                            else
                                broker.reply(
                                    connection,
                                    message.leaseId,
                                    message.actionId,
                                    {},
                                    BROWSER_ERROR.tabHidden
                                );
                        });
                    } else {
                        queueMicrotask(() =>
                            broker.reply(connection, message.leaseId, message.actionId, {
                                generation: '00000000-0000-4000-8000-000000000001',
                                top: {
                                    kind: 'site',
                                    origin: 'https://b.test',
                                    generation: '00000000-0000-4000-8000-000000000002',
                                },
                                frames: [],
                                complete: false,
                            })
                        );
                    }
                },
                close() {},
            };
            broker.connect(connection);
            broker.hello(connection, {
                type: 'hello',
                version: BROWSER_CONTRACT_VERSION,
                actions: [...BROWSER_ACTION_TYPES],
            });
            const repl = new BrowserRepl(broker, owner, async () => true);
            await expect(
                repl.execute('await tab.goto("https://a.test/")', new AbortController().signal, 'Opening')
            ).rejects.toThrow(state === 'paused' ? BROWSER_ERROR.paused : BROWSER_ERROR.tabHidden);
            expect(broker.publishApproved(owner, openings[0]!.leaseId, openings[0]!.actionId)).toBe(false);
            if (state === 'paused') broker.state(connection, openings[0]!.leaseId, 'active');
            await repl.execute('await tab.goto("https://a.test/")', new AbortController().signal);
            expect(requests).toEqual(['open', 'context', 'navigate', 'context', 'observe']);
            expect(broker.publishApproved(owner, openings[1]!.leaseId, openings[1]!.actionId)).toBe(false);
            expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('PRIVATE');
            broker.disconnect(connection);
        } finally {
            await h.stop();
        }
    }
);

test('a late decision after cancellation cannot authorize a later navigation', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Open a site' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const broker = h.daemon.services.browser;
        const requests: string[] = [];
        const connection: BrowserConnection = {
            send(message) {
                if (message.type === 'action') requests.push(message.action.type);
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const decision = Promise.withResolvers<boolean>();
        let asking = false;
        const repl = new BrowserRepl(broker, { runId, chatId: chat.id }, async () => {
            if (asking) return false;
            asking = true;
            return decision.promise;
        });
        const controller = new AbortController();
        const first = repl.execute('await tab.goto("https://a.test/")', controller.signal);
        await waitFor(() => asking, 'site prompt');
        controller.abort();
        await expect(first).rejects.toThrow();
        await expect(repl.execute('await tab.goto("https://b.test/")', new AbortController().signal)).rejects.toThrow(
            'Site access was denied'
        );
        decision.resolve(true);
        await Promise.resolve();
        expect(requests).toEqual([]);
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});

test('handoff completes when the desktop announces the handoff with its reply', async () => {
    const broker = new BrowserBroker();
    const actions: string[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            actions.push(message.action.type);
            queueMicrotask(() => {
                broker.reply(
                    connection,
                    message.leaseId,
                    message.actionId,
                    message.action.type === 'context'
                        ? context('https://a.test')
                        : { url: 'https://a.test/', title: 'Fixture', generation: 1, text: 'Handed off' }
                );
                if (message.action.type === 'handoff') broker.state(connection, message.leaseId, 'handed_off');
            });
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, { runId: 'run', chatId: 'chat' }, async () => true);
    const result = await repl.execute(
        'await tab.goto("https://a.test/"); await tab.requestUserTakeover("authentication"); await tab.click(1)',
        new AbortController().signal
    );
    expect(result.text).toContain('Handed off');
    expect(actions).toEqual(['open', 'context', 'handoff']);
    broker.disconnect(connection);
});

test.each(['denied', 'changed', 'hidden', 'paused', 'revoked'] as const)(
    'explicit recovery preserves the %s guard after an action failure',
    async guard => {
        const broker = new BrowserBroker();
        const owner = { runId: 'recovery-run', chatId: 'recovery-chat' };
        let failed = false;
        let leaseId = '';
        const requests: string[] = [];
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                leaseId = message.leaseId;
                requests.push(message.action.type);
                queueMicrotask(() => {
                    const probe = message.action.type === 'context';
                    if (message.action.type === 'click') failed = true;
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        probe
                            ? context(failed && guard === 'changed' ? 'http://127.0.0.1:9999' : 'http://127.0.0.1:8888')
                            : { url: 'http://127.0.0.1:8888/', tabId: 'fixture-tab', title: 'Fixture', generation: 1 },
                        message.action.type === 'click'
                            ? BROWSER_ERROR.staleRef(1)
                            : failed && probe && (guard === 'hidden' || guard === 'paused')
                              ? guard === 'hidden'
                                  ? BROWSER_ERROR.tabHidden
                                  : BROWSER_ERROR.paused
                              : undefined
                    );
                });
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(
            broker,
            owner,
            async origin => !(failed && guard === 'denied') && origin === 'http://127.0.0.1:8888'
        );
        try {
            await repl.execute('await tab.goto("http://127.0.0.1:8888/")', AbortSignal.timeout(5000));
            await expect(repl.execute('await tab.click(1)', AbortSignal.timeout(5000))).rejects.toThrow();
            if (guard === 'revoked') broker.closeRun(owner.runId);
            requests.length = 0;
            await expect(repl.execute('await tab.getAXState()', AbortSignal.timeout(5000))).rejects.toThrow();
            expect(requests).toEqual(guard === 'revoked' ? [] : ['context']);
            expect(broker.valid(owner, leaseId)).toBe(guard !== 'revoked');
            await expect(repl.execute('await tab.click({x:10,y:10})', AbortSignal.timeout(5000))).rejects.toThrow();
            expect(requests).toEqual(guard === 'revoked' ? [] : ['context']);
        } finally {
            broker.disconnect(connection);
        }
    }
);

test('caught input failure cannot trigger automatic recovery after successful input', async () => {
    const broker = new BrowserBroker();
    const requests: string[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            requests.push(message.action.type);
            const stale = message.action.type === 'click' && 'ref' in message.action.target;
            queueMicrotask(() =>
                broker.reply(
                    connection,
                    message.leaseId,
                    message.actionId,
                    message.action.type === 'context'
                        ? context('http://127.0.0.1:8888')
                        : {
                              url: 'http://127.0.0.1:8888/',
                              tabId: 'fixture-tab',
                              title: 'Fixture',
                              generation: 1,
                          },
                    stale ? BROWSER_ERROR.staleRef(1) : undefined
                )
            );
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const repl = new BrowserRepl(broker, { runId: 'run', chatId: 'chat' }, async () => true);
    try {
        await repl.execute('await tab.goto("http://127.0.0.1:8888/")', AbortSignal.timeout(5000));
        requests.length = 0;
        await repl.execute(
            'await tab.click({x:10,y:10}); try { await tab.click(1) } catch {}',
            AbortSignal.timeout(5000)
        );
        expect(requests).toEqual(['context', 'click', 'context', 'click']);
        await expect(repl.execute('await tab.click({x:10,y:10})', AbortSignal.timeout(5000))).rejects.toThrow();
        expect(requests).toEqual(['context', 'click', 'context', 'click']);
    } finally {
        broker.disconnect(connection);
    }
});

test('attaching a selected web page requires site approval and releases the lease when denied', async () => {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    try {
        const project = h.openRepo();
        const chat = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Check the open page' });
        await waitFor(() => h.run(runId).status === 'running', 'run');
        const run = h.run(runId);
        const owner = { runId, chatId: chat.id };
        const broker = h.daemon.services.browser;
        let leaseId = '';
        let actionId = '';
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                leaseId = message.leaseId;
                actionId = message.actionId;
                queueMicrotask(() =>
                    broker.reply(
                        connection,
                        leaseId,
                        actionId,
                        message.action.type === 'context'
                            ? context('https://selected.test')
                            : {
                                  url: 'https://selected.test/',
                                  title: 'Selected',
                                  generation: 1,
                                  text: 'SELECTED PAGE CONTENT',
                              }
                    )
                );
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const repl = new BrowserRepl(broker, owner, (origin, signal) =>
            h.daemon.services.runs.approveSite(run, origin, signal)
        );
        const pending = repl.execute(
            'await tab.attachSelected(); return await tab.getAXState()',
            new AbortController().signal
        );
        const approvals = () =>
            listItems(h.store.db, runId, 0).filter(item => item.body.kind === 'approval' && item.body.state === 'open');
        await waitFor(() => approvals().length > 0, 'site approval');
        const approval = approvals()[0];
        if (!approval || approval.body.kind !== 'approval') throw new Error('Missing approval');
        expect(approval.body.subject).toEqual({ kind: 'site', origin: 'https://selected.test' });
        h.daemon.services.runs.decide(runId, approval.body.approvalId, 'reject');
        await expect(pending).rejects.toThrow('Site access was denied');
        expect(broker.valid(owner, leaseId)).toBe(false);
        expect(broker.publishApproved(owner, leaseId, actionId)).toBe(false);
        expect(JSON.stringify(listItems(h.store.db, runId, 0))).not.toContain('SELECTED PAGE CONTENT');
        broker.disconnect(connection);
    } finally {
        await h.stop();
    }
});
