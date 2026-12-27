import { describe, expect, it } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR } from '@clowdy/protocol';

import { cleanTempDirs, latch, ScriptEngine, scriptEngines, startHarness } from '../../test/helpers';
import { getProject } from '../db/projects';
import { streamItems } from '../domain/items';
import { BrowserBroker } from './broker';

import type { BrowserActionRequest, BrowserHello, BrowserRequest } from '@clowdy/protocol';
import type { BrowserConnection } from './broker';

function desktop() {
    const messages: BrowserRequest[] = [];
    let closed = false;
    const connection: BrowserConnection = {
        send: message => {
            if (closed) throw new Error('Disconnected');
            messages.push(message);
        },
        close: () => (closed = true),
    };
    return { connection, messages, isClosed: () => closed };
}

const owner = { runId: 'run-1', chatId: 'chat-1' };
const signal = () => new AbortController().signal;
const page = (url = 'https://example.test/') => ({ url, title: 'Example', generation: 1 });
const hello = (patch: Partial<BrowserHello> = {}): BrowserHello => ({
    type: 'hello',
    version: BROWSER_CONTRACT_VERSION,
    actions: [...BROWSER_ACTION_TYPES],
    ...patch,
});

/** A broker with one desktop that has said hello. */
function connected(greeting: BrowserHello = hello(), broker = new BrowserBroker()) {
    const client = desktop();
    broker.connect(client.connection);
    broker.hello(client.connection, greeting);
    return { broker, client };
}

async function opened(broker: BrowserBroker, client: ReturnType<typeof desktop>) {
    const opening = broker.open(owner, 'https://example.test/', signal());
    const request = client.messages.at(-1) as BrowserActionRequest;
    broker.reply(client.connection, request.leaseId, request.actionId, page());
    return opening;
}

describe('the version handshake', () => {
    it('refuses a desktop that has not said hello and sends it nothing', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow(
            BROWSER_ERROR.updateRequired
        );
        expect(client.messages).toEqual([]);
    });

    it.each([
        ['an older version', hello({ version: BROWSER_CONTRACT_VERSION - 1 })],
        ['a newer version', hello({ version: BROWSER_CONTRACT_VERSION + 1 })],
        ['no actions', hello({ actions: [] })],
    ])('refuses a desktop whose hello has %s', async (_name, greeting) => {
        const { broker, client } = connected(greeting);
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow(
            BROWSER_ERROR.updateRequired
        );
        expect(client.messages).toEqual([]);
    });

    it('refuses an action the desktop did not list, on a lease it already holds', async () => {
        const { broker, client } = connected(hello({ actions: ['open', 'screenshot'] }));
        const { leaseId } = await opened(broker, client);
        await expect(broker.action(owner, leaseId, { type: 'observe' }, signal())).rejects.toThrow(
            BROWSER_ERROR.updateRequired
        );
        expect(client.messages).toHaveLength(1);
    });

    it('forgets a hello with the connection it came from', async () => {
        const { broker, client } = connected();
        broker.disconnect(client.connection);
        const next = desktop();
        broker.connect(next.connection);
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow(
            BROWSER_ERROR.updateRequired
        );
    });

    it('ignores a hello from a connection that is not the current one', async () => {
        const { broker } = connected(hello({ version: BROWSER_CONTRACT_VERSION + 1 }));
        const stranger = desktop();
        broker.hello(stranger.connection, hello());
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow(
            BROWSER_ERROR.updateRequired
        );
    });
});

describe('browser leases', () => {
    it('releases idle control after pending and staged browser work finishes', async () => {
        const { broker, client } = connected(hello(), new BrowserBroker(2_000, undefined, 20));
        const reasons: string[] = [];
        const stopWatching = broker.watch(owner, reason => reasons.push(reason));
        try {
            const opening = await opened(broker, client);
            expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(true);
            const acting = broker.action(owner, opening.leaseId, { type: 'observe' }, signal());
            const request = client.messages.at(-1) as BrowserActionRequest;
            await Bun.sleep(60);
            expect(client.messages.at(-1)).toEqual(request);
            broker.reply(client.connection, request.leaseId, request.actionId, page());
            const action = await acting;
            await Bun.sleep(60);
            expect(client.messages.at(-1)).toEqual(request);
            expect(broker.publishApproved(owner, opening.leaseId, action.actionId)).toBe(true);

            await Bun.sleep(60);
            expect(client.messages.at(-1)).toEqual({ type: 'end', leaseId: opening.leaseId });
            expect(broker.valid(owner, opening.leaseId)).toBe(false);
            expect(reasons).toEqual([]);
        } finally {
            stopWatching();
            broker.stop();
        }
    });

    it.each(['paused', 'handed_off'] as const)('keeps a user-directed %s until control resumes', async state => {
        const { broker, client } = connected(hello(), new BrowserBroker(2_000, undefined, 20));
        try {
            const { leaseId, actionId } = await opened(broker, client);
            expect(broker.publishApproved(owner, leaseId, actionId)).toBe(true);
            broker.state(client.connection, leaseId, state);
            await Bun.sleep(60);
            expect(client.messages.some(message => message.type === 'end')).toBe(false);

            broker.state(client.connection, leaseId, 'active');
            await Bun.sleep(60);
            expect(client.messages.at(-1)).toEqual({ type: 'end', leaseId });
        } finally {
            broker.stop();
        }
    });

    it('delivers the supplied call title on opening and probing without retaining an old title', async () => {
        const { broker, client } = connected();
        const opening = broker.open(owner, 'https://example.test/', signal(), { callTitle: '  Review the page  ' });
        const openRequest = client.messages.at(-1) as BrowserActionRequest;
        expect(openRequest.callTitle).toBe('Review the page');
        broker.reply(client.connection, openRequest.leaseId, openRequest.actionId, page());
        const { leaseId } = await opening;
        const probing = broker.probe(owner, leaseId, signal(), 'Check the site');
        const probeRequest = client.messages.at(-1) as BrowserActionRequest;
        expect(probeRequest.callTitle).toBe('Check the site');
        const generation = '123e4567-e89b-42d3-a456-426614174000';
        broker.reply(client.connection, leaseId, probeRequest.actionId, {
            generation,
            top: { kind: 'site', origin: 'https://example.test', generation },
            frames: [],
            complete: false,
        });
        await probing;
        const untitled = broker.probe(owner, leaseId, signal());
        const untitledRequest = client.messages.at(-1) as BrowserActionRequest;
        expect(untitledRequest.callTitle).toBeUndefined();
        broker.reply(client.connection, leaseId, untitledRequest.actionId, {
            generation,
            top: { kind: 'site', origin: 'https://example.test', generation },
            frames: [],
            complete: false,
        });
        await untitled;
    });

    it('does not dispatch an invalid call title', async () => {
        const { broker, client } = connected();
        await expect(
            broker.open(owner, 'https://example.test/', signal(), { callTitle: ' '.repeat(3) })
        ).rejects.toThrow('Invalid browser call title');
        expect(client.messages.some(message => message.type === 'action')).toBe(false);
    });

    it('clears a title only for the lease owner without dispatching an action', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        expect(broker.clearCallTitle({ ...owner, chatId: 'other' }, leaseId)).toBe(false);
        expect(broker.clearCallTitle(owner, leaseId)).toBe(true);
        expect(client.messages.at(-1)).toEqual({ type: 'activity', leaseId });
        broker.closeRun(owner.runId);
        expect(broker.clearCallTitle(owner, leaseId)).toBe(false);
    });
    it.each([
        ['before the first continuation', (cancel: () => void) => cancel()],
        ['between action and open continuations', (cancel: () => void) => queueMicrotask(cancel)],
    ])('ends an opening canceled %s after its reply', async (_label, cancel) => {
        const { broker, client } = connected();
        const controller = new AbortController();
        const opening = broker.open(owner, 'https://example.test/', controller.signal);
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, page());
        cancel(() => controller.abort());
        await expect(opening).rejects.toThrow();
        expect(broker.valid(owner, request.leaseId)).toBe(false);
        expect(broker.publishApproved(owner, request.leaseId, request.actionId)).toBe(false);
    });
    it('returns only a validated metadata context without publishing or replacing the staged opening', async () => {
        const { broker, client } = connected();
        const opening = await opened(broker, client);
        const pending = broker.probe(owner, opening.leaseId, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        const generation = '123e4567-e89b-42d3-a456-426614174000';
        const context = {
            generation,
            top: { kind: 'site' as const, origin: 'https://example.test', generation },
            frames: [],
            complete: false,
        };
        broker.reply(desktop().connection, opening.leaseId, request.actionId, context);
        broker.reply(client.connection, opening.leaseId, request.actionId, context);
        expect(await pending).toEqual(context);
        expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(true);
        expect(broker.publishApproved(owner, opening.leaseId, request.actionId)).toBe(false);
    });

    it('ends a probe canceled immediately after its reply', async () => {
        const { broker, client } = connected();
        const opening = await opened(broker, client);
        const controller = new AbortController();
        const pending = broker.probe(owner, opening.leaseId, controller.signal);
        const request = client.messages.at(-1) as BrowserActionRequest;
        const generation = '123e4567-e89b-42d3-a456-426614174000';
        broker.reply(client.connection, opening.leaseId, request.actionId, {
            generation,
            top: { kind: 'site', origin: 'https://example.test', generation },
            frames: [],
            complete: false,
        });
        controller.abort();
        await expect(pending).rejects.toThrow();
        expect(broker.valid(owner, opening.leaseId)).toBe(false);
        expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(false);
    });

    it('rejects context that claims completeness or carries page data', async () => {
        const { broker, client } = connected();
        const opening = await opened(broker, client);
        const generation = '123e4567-e89b-42d3-a456-426614174000';
        const first = broker.probe(owner, opening.leaseId, signal());
        const firstRequest = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, opening.leaseId, firstRequest.actionId, {
            generation,
            top: { kind: 'site', origin: 'https://example.test', generation },
            frames: [],
            complete: true,
        });
        await expect(first).rejects.toThrow('Invalid browser context');
        const second = broker.probe(owner, opening.leaseId, signal());
        const secondRequest = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, opening.leaseId, secondRequest.actionId, {
            generation,
            top: { kind: 'site', origin: 'https://example.test', generation },
            frames: [],
            complete: false,
            title: 'private',
        });
        await expect(second).rejects.toThrow('Invalid browser context');
        expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(true);
    });
    it('dispatches page actions and consumes staged results at most once', async () => {
        const { broker, client } = connected();
        const opening = await opened(broker, client);
        const pending = broker.action(owner, opening.leaseId, { type: 'observe' }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, { ...page(), text: 'Page content' });
        expect((await pending).result.text).toBe('Page content');
        expect(broker.publishApproved(owner, request.leaseId, request.actionId)).toBe(true);
        expect(broker.publishApproved(owner, request.leaseId, request.actionId)).toBe(false);
    });
    it('completes a handoff when its state arrives immediately after the reply', async () => {
        const { broker, client } = connected();
        const opening = await opened(broker, client);
        const pending = broker.action(owner, opening.leaseId, { type: 'handoff', reason: 'authentication' }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, { ...page(), text: 'Handed off' });
        broker.state(client.connection, request.leaseId, 'handed_off');
        const response = await pending;
        expect(response.result.text).toBe('Handed off');
        expect(broker.publishApproved(owner, opening.leaseId, response.actionId)).toBe(true);
        expect(broker.publishApproved(owner, opening.leaseId, response.actionId)).toBe(false);
    });
    it('binds the tab to its originating run and chat', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        await expect(
            broker.action({ runId: 'run-2', chatId: owner.chatId }, leaseId, { type: 'observe' }, signal())
        ).rejects.toThrow();
        await expect(
            broker.action({ runId: owner.runId, chatId: 'chat-2' }, leaseId, { type: 'observe' }, signal())
        ).rejects.toThrow();
        expect({
            owner: broker.valid(owner, leaseId),
            otherRun: broker.valid({ runId: 'run-2', chatId: owner.chatId }, leaseId),
            otherChat: broker.valid({ runId: owner.runId, chatId: 'chat-2' }, leaseId),
            sent: client.messages.length,
        }).toEqual({ owner: true, otherRun: false, otherChat: false, sent: 1 });
    });

    it('sends the action with the lease, run and chat the daemon holds', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        void broker.action(owner, leaseId, { type: 'click', target: { ref: 4 } }, signal()).catch(() => undefined);
        expect(client.messages.at(-1)).toMatchObject({
            type: 'action',
            leaseId,
            ...owner,
            action: { type: 'click', target: { ref: 4 } },
        });
    });

    it('can request attachment to the page the user selected', async () => {
        const { broker, client } = connected();
        const opening = broker.open(owner, 'about:blank', signal(), { attachSelected: true });
        const request = client.messages.at(-1) as BrowserActionRequest;
        expect(request.action).toEqual({ type: 'open', url: 'about:blank', attachSelected: true });
        broker.reply(client.connection, request.leaseId, request.actionId, page());
        await opening;
    });

    it('rejects an interrupted action and ignores its late reply after resume', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const interrupted = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const old = client.messages.at(-1) as BrowserActionRequest;
        broker.state(client.connection, leaseId, 'paused');
        await expect(interrupted).rejects.toThrow(BROWSER_ERROR.paused);
        await expect(broker.action(owner, leaseId, { type: 'observe' }, signal())).rejects.toThrow(
            BROWSER_ERROR.paused
        );
        broker.state(client.connection, leaseId, 'active');
        const next = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const current = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, leaseId, old.actionId, { ...page(), text: 'stale' });
        broker.reply(client.connection, leaseId, current.actionId, { ...page(), text: 'fresh' });
        expect((await next).result.text).toBe('fresh');
    });

    it('keeps a paused opening for the same run to resume', async () => {
        const { broker, client } = connected();
        const opening = broker.open(owner, 'https://example.test/', signal());
        const first = client.messages.at(-1) as BrowserActionRequest;
        broker.state(client.connection, first.leaseId, 'paused');
        await expect(opening).rejects.toThrow(BROWSER_ERROR.paused);
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow(BROWSER_ERROR.paused);
        expect(client.messages.some(message => message.type === 'end')).toBe(false);
        broker.state(client.connection, first.leaseId, 'active');
        const retry = broker.open(owner, 'https://example.test/', signal());
        const second = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, first.leaseId, first.actionId, page());
        broker.reply(client.connection, second.leaseId, second.actionId, page());
        expect((await retry).leaseId).toBe(first.leaseId);
    });

    it('reopens a previously controlled tab on the same lease after the user shows it', async () => {
        const { broker, client } = connected();
        const { leaseId, actionId } = await opened(broker, client);
        expect(broker.publishApproved(owner, leaseId, actionId)).toBe(true);
        const opening = broker.open(owner, 'https://example.test/', signal());
        const first = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, first.leaseId, first.actionId, undefined, BROWSER_ERROR.tabHidden);
        await expect(opening).rejects.toThrow(BROWSER_ERROR.tabHidden);
        const retry = broker.open(owner, 'https://example.test/', signal());
        const second = client.messages.at(-1) as BrowserActionRequest;
        expect(second.leaseId).toBe(leaseId);
        broker.reply(client.connection, second.leaseId, second.actionId, page());
        await retry;
    });

    it('does not cancel an opening when the same run opens again concurrently', async () => {
        const { broker, client } = connected();
        const opening = broker.open(owner, 'https://example.test/', signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow('busy');
        broker.reply(client.connection, request.leaseId, request.actionId, page());
        expect((await opening).leaseId).toBe(request.leaseId);
        expect(client.messages.some(message => message.type === 'end')).toBe(false);
    });

    it('allows one pending action per lease', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        void broker.action(owner, leaseId, { type: 'observe' }, signal()).catch(() => undefined);
        await expect(broker.action(owner, leaseId, { type: 'observe' }, signal())).rejects.toThrow('busy');
    });

    it('ends a lease that times out and rejects what it still waits for', async () => {
        const broker = new BrowserBroker(5);
        const client = desktop();
        broker.connect(client.connection);
        broker.hello(client.connection, hello());
        const { leaseId } = await opened(broker, client);
        await expect(broker.action(owner, leaseId, { type: 'observe' }, signal())).rejects.toThrow('timed out');
        expect(client.messages.at(-1)).toEqual({ type: 'end', leaseId });
        await expect(broker.action(owner, leaseId, { type: 'observe' }, signal())).rejects.toThrow('unavailable');
    });

    it('drops a late reply after timeout while a new lease is opening', async () => {
        const broker = new BrowserBroker(10);
        const client = desktop();
        broker.connect(client.connection);
        broker.hello(client.connection, hello());
        const { leaseId } = await opened(broker, client);
        const timed = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const old = client.messages.at(-1) as BrowserActionRequest;
        await expect(timed).rejects.toThrow('timed out');
        const reopening = broker.open(owner, 'https://example.test/', signal());
        const next = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, old.leaseId, old.actionId, { ...page(), text: 'stale' });
        broker.reply(client.connection, next.leaseId, next.actionId, { ...page(), text: 'fresh' });
        expect((await reopening).result.text).toBe('fresh');
    });

    it('rejects pending work on disconnect and refuses new tabs', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        broker.disconnect(client.connection);
        await expect(pending).rejects.toThrow('disconnected');
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow('unavailable');
    });

    it('cancels pending work and ends the lease', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const controller = new AbortController();
        const pending = broker.action(owner, leaseId, { type: 'observe' }, controller.signal);
        controller.abort();
        await expect(pending).rejects.toThrow('cancelled');
        expect(broker.valid(owner, leaseId)).toBe(false);
    });

    it('ends the leases of a run when it ends and leaves the others', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        broker.closeRun('run-2');
        expect(broker.valid(owner, leaseId)).toBe(true);
        broker.closeRun(owner.runId);
        await expect(pending).rejects.toThrow();
        expect(broker.valid(owner, leaseId)).toBe(false);
    });

    it('ends the leases of a superseded desktop connection and closes it', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        broker.connect(desktop().connection);
        await expect(pending).rejects.toThrow();
        expect({ valid: broker.valid(owner, leaseId), closed: client.isClosed() }).toEqual({
            valid: false,
            closed: true,
        });
    });

    it('does not return an opened tab that ends between promise continuations', async () => {
        const { broker, client } = connected();
        const opening = broker.open(owner, 'https://example.test/', signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, page());
        queueMicrotask(() => broker.closeRun(owner.runId));
        await expect(opening).rejects.toThrow();
    });
});

describe('a desktop reply', () => {
    it('is dropped when it answers another action, so the real answer still completes it', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, leaseId, 'some-earlier-action', { ...page(), text: 'stale' });
        broker.reply(client.connection, leaseId, request.actionId, { ...page(), text: 'fresh' });
        expect((await pending).result.text).toBe('fresh');
    });

    it('is dropped when it comes from a connection that does not hold the lease', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(desktop().connection, leaseId, request.actionId, { ...page(), text: 'foreign' });
        broker.reply(client.connection, leaseId, request.actionId, { ...page(), text: 'own' });
        expect((await pending).result.text).toBe('own');
    });

    it('cannot complete an action after its lease has ended', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.closeRun(owner.runId);
        broker.reply(client.connection, leaseId, request.actionId, { ...page(), text: 'late' });
        await expect(pending).rejects.toThrow();
    });

    it('fails that action with the desktop sentence when it carries an error', async () => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'click', target: { ref: 12 } }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, leaseId, request.actionId, undefined, BROWSER_ERROR.staleRef(12));
        await expect(pending).rejects.toThrow(BROWSER_ERROR.staleRef(12));
        expect(broker.valid(owner, leaseId)).toBe(true);
    });

    it.each([
        ['no generation', { url: 'https://example.test/', title: 'Example' }],
        ['text over the limit', { ...page(), text: 'x'.repeat(100_001) }],
        [
            'a capture over the limit',
            { ...page(), image: { mimeType: 'image/png', data: 'x'.repeat(4 * 1024 * 1024 + 1) } },
        ],
        ['a field the contract does not have', { ...page(), eval: 'alert(1)' }],
    ])('fails that action when the result has %s', async (_name, result) => {
        const { broker, client } = connected();
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'observe' }, signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, leaseId, request.actionId, result);
        await expect(pending).rejects.toThrow('Invalid browser result');
    });
});

it('consumes staged openings without publishing their contents to history', async () => {
    const hold = latch();
    const engine = new ScriptEngine(async function* ({ options, number }) {
        yield { type: 'session', sessionId: `s-${number}` };
        await hold.wait(options.signal);
        yield { type: 'done', result: 'finished' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const run = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Test',
        });
        const own = { runId: run.id, chatId: chat.id };
        const broker = new BrowserBroker(30_000, h.store);
        const client = desktop();
        broker.connect(client.connection);
        broker.hello(client.connection, hello());
        const opening = broker.open(own, 'https://example.test/private', signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        const beforeReply = h.store.headCursor();
        broker.reply(client.connection, request.leaseId, request.actionId, { ...page(), text: 'private page' });
        expect(h.store.headCursor()).toBe(beforeReply);
        const result = await opening;
        // Run initialization can publish a chat update while the opening promise settles.
        const beforeApproval = h.store.headCursor();
        expect(broker.publishApproved(own, result.leaseId, result.actionId)).toBe(true);
        expect(broker.publishApproved(own, result.leaseId, result.actionId)).toBe(false);
        expect(h.store.headCursor()).toBe(beforeApproval);
        expect(h.store.db.query('SELECT count(*) AS n FROM tool_images').get()).toEqual({ n: 0 });
        const history = JSON.stringify({
            items: streamItems(h.store, run.id, 0),
            events: h.store.eventsAfter(beforeReply, project.id, 20),
        });
        expect(history).not.toContain('private page');
        expect(history).not.toContain('https://example.test/private');
    } finally {
        await h.stop();
        cleanTempDirs();
    }
});

it('keeps broker results and captures out of history', async () => {
    const hold = latch();
    const engine = new ScriptEngine(async function* ({ options, number }) {
        yield { type: 'session', sessionId: `s-${number}` };
        await hold.wait(options.signal);
        yield { type: 'done', result: 'finished' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const run = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Test',
        });
        const own = { runId: run.id, chatId: chat.id };
        const broker = new BrowserBroker(30_000, h.store);
        const client = desktop();
        broker.connect(client.connection);
        broker.hello(client.connection, hello());
        const opening = broker.open(own, 'https://example.test/private?secret=1', signal());
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, {
            ...page('https://example.test/private?secret=1#token'),
            title: 'private title',
            text: 'private text',
            notices: ['private notice'],
            uiImage: { mimeType: 'image/png', data: 'AAAA' },
        });
        const opened = await opening;
        expect(opened.result.text).toBe('private text');
        expect(broker.publishApproved(own, opened.leaseId, opened.actionId)).toBe(true);
        const history = JSON.stringify(streamItems(h.store, run.id, 0));
        expect(history).not.toContain('private');
        expect(history).not.toContain('secret');
        expect(history).not.toContain('token');
        expect(h.store.db.query('SELECT count(*) AS n FROM tool_images').get()).toEqual({ n: 0 });
    } finally {
        await h.stop();
        cleanTempDirs();
    }
});

it('discards denied, canceled, superseded and disconnected results', async () => {
    const { broker, client } = connected();
    const first = await opened(broker, client);
    broker.discardResult(owner, first.leaseId, first.actionId);
    expect(broker.publishApproved(owner, first.leaseId, first.actionId)).toBe(false);
    const controller = new AbortController();
    const pending = broker.action(owner, first.leaseId, { type: 'observe' }, controller.signal);
    const request = client.messages.at(-1) as BrowserActionRequest;
    broker.reply(client.connection, first.leaseId, request.actionId, page());
    await pending;
    controller.abort();
    expect(broker.publishApproved(owner, first.leaseId, request.actionId)).toBe(false);
    const reopened = await opened(broker, client);
    const another = broker.action(owner, reopened.leaseId, { type: 'observe' }, signal());
    const second = client.messages.at(-1) as BrowserActionRequest;
    broker.reply(client.connection, reopened.leaseId, second.actionId, page());
    await another;
    const last = broker.action(owner, reopened.leaseId, { type: 'observe' }, signal());
    const third = client.messages.at(-1) as BrowserActionRequest;
    expect(broker.publishApproved(owner, reopened.leaseId, second.actionId)).toBe(false);
    broker.reply(client.connection, reopened.leaseId, third.actionId, page());
    await last;
    broker.disconnect(client.connection);
    expect(broker.publishApproved(owner, reopened.leaseId, third.actionId)).toBe(false);
});

it('returns immutable path-free metadata from an explicit context probe', async () => {
    const { broker, client } = connected();
    const send = client.connection.send;
    const generation = '123e4567-e89b-42d3-a456-426614174000';
    client.connection.send = message => {
        send(message);
        if (message.type === 'action' && message.action.type === 'context')
            queueMicrotask(() =>
                broker.reply(client.connection, message.leaseId, message.actionId, {
                    generation,
                    top: { kind: 'site', origin: 'https://example.test', generation },
                    frames: [{ kind: 'opaque', generation }],
                    complete: false,
                })
            );
    };
    const response = await opened(broker, client);
    const context = await broker.probe(owner, response.leaseId, signal());
    expect(context).toEqual({
        generation,
        top: { kind: 'site', origin: 'https://example.test', generation },
        frames: [{ kind: 'opaque', generation }],
        complete: false,
    });
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.top)).toBe(true);
    expect(Object.isFrozen(context.frames)).toBe(true);
    expect(Object.isFrozen(context.frames[0])).toBe(true);
});

it('rejects malformed explicit metadata without consuming a staged opening', async () => {
    const { broker, client } = connected();
    const opening = await opened(broker, client);
    const pending = broker.probe(owner, opening.leaseId, signal());
    const probe = client.messages.at(-1) as BrowserActionRequest;
    broker.reply(client.connection, probe.leaseId, probe.actionId, { generation: '/private/path' });
    await expect(pending).rejects.toThrow('Invalid browser context');
    expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(true);
});

it('allows only the owner to consume a staged result once', async () => {
    const { broker, client } = connected();
    const opening = await opened(broker, client);
    expect(broker.publishApproved({ ...owner, chatId: 'other' }, opening.leaseId, opening.actionId)).toBe(false);
    expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(true);
    expect(broker.publishApproved(owner, opening.leaseId, opening.actionId)).toBe(false);
});

it('serializes concurrent openings', async () => {
    const { broker, client } = connected();
    const opening = broker.open(owner, 'https://example.test/', signal());
    const request = client.messages.at(-1) as BrowserActionRequest;
    await expect(broker.open(owner, 'https://other.test/', signal())).rejects.toThrow('busy');
    await expect(broker.probe(owner, request.leaseId, signal())).rejects.toThrow('busy');
    broker.reply(client.connection, request.leaseId, request.actionId, page());
    expect((await opening).leaseId).toBe(request.leaseId);
});

it('keeps the opening bound to the original owner when the caller mutates its object', async () => {
    const { broker, client } = connected();
    const mutableOwner = { ...owner };
    const opening = broker.open(mutableOwner, 'https://example.test/', signal());
    const request = client.messages.at(-1) as BrowserActionRequest;
    mutableOwner.chatId = 'foreign';
    broker.reply(client.connection, request.leaseId, request.actionId, page());
    await Bun.sleep(0);
    const probe = client.messages.at(-1) as BrowserActionRequest;
    const generation = '123e4567-e89b-42d3-a456-426614174000';
    expect(probe.chatId).toBe(owner.chatId);
    broker.reply(client.connection, probe.leaseId, probe.actionId, {
        generation,
        top: { kind: 'site', origin: 'https://example.test', generation },
        frames: [],
        complete: false,
    });
    const result = await opening;
    expect(broker.valid(owner, result.leaseId)).toBe(true);
    expect(broker.valid(mutableOwner, result.leaseId)).toBe(false);
});

it.each([BROWSER_ERROR.paused, BROWSER_ERROR.tabHidden])(
    'isolates an explicit probe error %s from another owner',
    async error => {
        const { broker, client } = connected();
        const other = { runId: 'run-2', chatId: 'chat-2' };
        const opening = broker.open(owner, 'https://example.test/', signal(), { callTitle: 'First' });
        const first = client.messages.at(-1) as BrowserActionRequest;
        const otherOpening = broker.open(other, 'https://example.test/', signal(), { callTitle: 'Second' });
        const handledOther = otherOpening.catch(() => undefined);
        const second = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, first.leaseId, first.actionId, page());
        await opening;
        const probing = broker.probe(owner, first.leaseId, signal());
        const probe = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, probe.leaseId, probe.actionId, undefined, error);
        await expect(probing).rejects.toThrow(error);
        expect(broker.valid(owner, first.leaseId)).toBe(true);
        expect(broker.valid(other, second.leaseId)).toBe(true);
        broker.closeRun(other.runId);
        await handledOther;
    }
);

it.each([BROWSER_ERROR.paused, BROWSER_ERROR.tabHidden])(
    'clears a retained opening title after a direct %s error while holding the operation slot',
    async error => {
        const { broker, client } = connected();
        const { leaseId, actionId } = await opened(broker, client);
        expect(broker.publishApproved(owner, leaseId, actionId)).toBe(true);
        const send = client.connection.send;
        let concurrent: Promise<string> | undefined;
        client.connection.send = message => {
            send(message);
            if (message.type === 'activity')
                concurrent = broker.open(owner, 'https://example.test/', signal(), { callTitle: 'Next' }).then(
                    () => 'opened',
                    reason => reason.message
                );
        };
        const opening = broker.open(owner, 'https://example.test/', signal(), { callTitle: 'First' });
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, undefined, error);
        await expect(opening).rejects.toThrow(error);
        expect(concurrent).toBeDefined();
        expect(await concurrent).toBe('Browser tab is busy');
        expect(client.messages.filter(message => message.type === 'activity')).toEqual([
            { type: 'activity', leaseId: request.leaseId },
        ]);
        expect(broker.valid(owner, request.leaseId)).toBe(true);
        broker.closeRun(owner.runId);
    }
);

it('surfaces safe ownership and debugger errors while masking unknown desktop errors', async () => {
    const { broker, client } = connected();
    for (const [raw, expected] of [
        [BROWSER_ERROR.otherChat, BROWSER_ERROR.otherChat],
        [BROWSER_ERROR.debuggerUnavailable, BROWSER_ERROR.debuggerUnavailable],
        [BROWSER_ERROR.localAttachmentRequired, BROWSER_ERROR.localAttachmentRequired],
        [BROWSER_ERROR.optionUnavailable, BROWSER_ERROR.optionUnavailable],
        [BROWSER_ERROR.dialogOpen, BROWSER_ERROR.dialogOpen],
        ['https://secret.example/token', 'Browser action failed'],
    ]) {
        const opening = broker.open(owner, 'https://example.test/', signal(), { attachSelected: true });
        const request = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, undefined, raw);
        await expect(opening).rejects.toThrow(expected);
    }
});
