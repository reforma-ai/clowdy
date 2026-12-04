import { describe, expect, it } from 'bun:test';

import { BrowserBroker } from './broker';

import type { BrowserConnection, BrowserMessage, BrowserRequest } from './broker';

function desktop() {
    const messages: BrowserMessage[] = [];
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

async function opened(broker: BrowserBroker, client: ReturnType<typeof desktop>) {
    const opening = broker.open(owner, 'https://example.test/', signal());
    const request = client.messages.at(-1) as BrowserRequest;
    broker.reply(client.connection, request.leaseId, request.actionId, { url: 'https://example.test/' });
    return opening;
}

describe('browser leases', () => {
    it('binds the tab to its originating run and chat', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        await expect(
            broker.action({ runId: 'run-2', chatId: owner.chatId }, leaseId, { type: 'inspect' }, signal())
        ).rejects.toThrow();
        await expect(
            broker.action({ runId: owner.runId, chatId: 'chat-2' }, leaseId, { type: 'inspect' }, signal())
        ).rejects.toThrow();
        expect(client.messages).toHaveLength(1);
    });

    it('rejects a pending action on takeover and ignores its late result', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'inspect' }, signal());
        const request = client.messages.at(-1) as BrowserRequest;
        broker.takeover(client.connection, leaseId);
        broker.reply(client.connection, leaseId, request.actionId, { text: 'stale' });
        await expect(pending).rejects.toThrow();
        await expect(broker.action(owner, leaseId, { type: 'inspect' }, signal())).rejects.toThrow();
    });

    it('revokes a timed-out lease and notifies the desktop', async () => {
        const broker = new BrowserBroker(5);
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        await expect(broker.action(owner, leaseId, { type: 'inspect' }, signal())).rejects.toThrow('timed out');
        expect(client.messages.slice(-2)).toEqual([
            { type: 'revoke', leaseId },
            { type: 'released', leaseId },
        ]);
        await expect(broker.action(owner, leaseId, { type: 'inspect' }, signal())).rejects.toThrow();
    });

    it('rejects pending work on disconnect and refuses new tabs', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'inspect' }, signal());
        broker.disconnect(client.connection);
        await expect(pending).rejects.toThrow('disconnected');
        await expect(broker.open(owner, 'https://example.test/', signal())).rejects.toThrow('unavailable');
    });

    it('cancels pending work and revokes the lease', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        const controller = new AbortController();
        const pending = broker.action(owner, leaseId, { type: 'inspect' }, controller.signal);
        controller.abort();
        await expect(pending).rejects.toThrow('cancelled');
        expect(client.messages.slice(-2)).toEqual([
            { type: 'revoke', leaseId },
            { type: 'released', leaseId },
        ]);
    });

    it('rejects a reply followed by takeover before it is delivered', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'screenshot' }, signal());
        const request = client.messages.at(-1) as BrowserRequest;
        broker.reply(client.connection, leaseId, request.actionId, { image: 'capture' });
        broker.takeover(client.connection, leaseId);
        await expect(pending).rejects.toThrow();
    });

    it('revokes and closes a superseded desktop connection', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const { leaseId } = await opened(broker, client);
        const pending = broker.action(owner, leaseId, { type: 'inspect' }, signal());
        broker.connect(desktop().connection);
        await expect(pending).rejects.toThrow();
        expect({ last: client.messages.slice(-2), closed: client.isClosed() }).toEqual({
            last: [
                { type: 'revoke', leaseId },
                { type: 'released', leaseId },
            ],
            closed: true,
        });
    });

    it('does not return an opened tab revoked between promise continuations', async () => {
        const broker = new BrowserBroker();
        const client = desktop();
        broker.connect(client.connection);
        const opening = broker.open(owner, 'https://example.test/', signal());
        const request = client.messages.at(-1) as BrowserRequest;
        broker.reply(client.connection, request.leaseId, request.actionId, {});
        queueMicrotask(() => broker.takeover(client.connection, request.leaseId));
        await expect(opening).rejects.toThrow();
    });

    it('allows a reconnected desktop to recover while a frozen result is undelivered', async () => {
        const broker = new BrowserBroker();
        const first = desktop();
        broker.connect(first.connection);
        const { leaseId } = await opened(broker, first);
        const acknowledge = broker.delivery(owner, leaseId);
        if (!acknowledge) throw new Error('Missing delivery');
        first.connection.close();
        broker.disconnect(first.connection);
        const second = desktop();
        broker.connect(second.connection);
        broker.takeover(second.connection, leaseId);
        expect(second.messages).toEqual([{ type: 'released', leaseId }]);
        acknowledge();
        expect(second.messages).toEqual([{ type: 'released', leaseId }]);
        broker.takeover(second.connection, leaseId);
        expect(second.messages.at(-1)).toEqual({ type: 'released', leaseId });
    });
});
