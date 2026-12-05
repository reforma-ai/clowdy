import { describe, expect, it } from 'bun:test';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR } from '@clowdy/protocol';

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
function connected(greeting: BrowserHello = hello()) {
    const broker = new BrowserBroker();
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

    it('retries a hidden opening on the same lease after the user shows it', async () => {
        const { broker, client } = connected();
        const opening = broker.open(owner, 'https://example.test/', signal());
        const first = client.messages.at(-1) as BrowserActionRequest;
        broker.reply(client.connection, first.leaseId, first.actionId, undefined, BROWSER_ERROR.tabHidden);
        await expect(opening).rejects.toThrow(BROWSER_ERROR.tabHidden);
        const retry = broker.open(owner, 'https://example.test/', signal());
        const second = client.messages.at(-1) as BrowserActionRequest;
        expect(second.leaseId).toBe(first.leaseId);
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
