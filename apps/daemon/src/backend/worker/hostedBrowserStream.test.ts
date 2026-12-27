import { afterAll, expect, test } from 'bun:test';

import { decodeHostedBrowserStreamFrame } from '../../../../../packages/protocol/src/hostedBrowserStream';
import { cleanTempDirs, startHarness } from '../../../test/helpers';
import { LOCAL_OWNER_ACTOR, memberActor } from '../../actor';
import { HostedBrowserStream } from '../../browser/hosted-stream';
import { conflict } from '../../errors';
import { tunnelFrame, tunnelFrames } from '../workspace/socket';
import { hostedBrowserStreamResponse, openHostedBrowserStream } from './hostedBrowserStream';

const sessionId = '11111111-1111-4111-8111-111111111111';
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
function fixture(
    timeout = 2000,
    control: (revision?: number) => Promise<void> = async () => {},
    favicon: () => string | undefined = () => undefined
) {
    const abort = new AbortController();
    const actions: string[] = [];
    const stream = new HostedBrowserStream(
        {
            present: async frame => ({
                ...frame,
                data: Buffer.from([255, 216]),
                format: 'jpeg',
                url: 'http://fixture/',
                favicon: favicon(),
                controls: { canGoBack: false, canGoForward: false, viewport: null },
            }),
            control: async (action, revision) => {
                actions.push(action.action);
                await control(revision);
            },
            pause() {},
            resume() {},
            active() {},
            closed() {},
        },
        [abort.signal]
    );
    let input!: ReadableStreamDefaultController<Uint8Array>;
    const response = hostedBrowserStreamResponse(
        stream,
        sessionId,
        new ReadableStream({
            start: c => {
                input = c;
            },
        }),
        abort.signal,
        { acknowledgementTimeoutMs: timeout }
    );
    const send = (value: Record<string, unknown>) =>
        input.enqueue(tunnelFrame(JSON.stringify(value.type === 'control' ? { inputEpoch: 0, ...value } : value)));
    return {
        stream,
        actions,
        output: tunnelFrames(response.body!),
        send,
        stop: () => abort.abort(),
        offer: (sequence: number) =>
            stream.offer({
                sequence,
                revision: 0,
                data: '',
                url: 'http://localhost/',
                crop: { x: 0, y: 0, width: 800, height: 600 },
            }),
        ack: (sequence: number) => send({ type: 'ack', version: 1, sequence }),
        control: (id: number) =>
            send({
                type: 'control',
                version: 1,
                id,
                revision: 0,
                action: { action: 'click', sessionId, x: 0.5, y: 0.25 },
            }),
    };
}
function frame(result: IteratorResult<string | Uint8Array>) {
    if (result.done || typeof result.value === 'string') throw new Error('Expected binary frame');
    return decodeHostedBrowserStreamFrame(result.value);
}
test('frames go out ahead of acknowledgements, and past the window only the newest follows', async () => {
    const f = fixture();
    try {
        for (const sequence of [1, 2, 3]) {
            f.offer(sequence);
            expect(frame(await f.output.next())?.sequence).toBe(sequence);
        }
        const next = f.output.next();
        f.offer(4);
        f.offer(5);
        expect(await Promise.race([next.then(() => 'frame'), tick().then(() => 'waiting')])).toBe('waiting');
        f.ack(2);
        expect(frame(await next)?.sequence).toBe(5);
    } finally {
        f.stop();
    }
});
test('an icon travels only when it changes', async () => {
    const favicon = 'data:image/png;base64,iVBORw0KGgo=';
    const icons = [favicon, favicon, undefined, undefined];
    const f = fixture(2000, undefined, () => icons.shift());
    try {
        const seen: unknown[] = [];
        for (const sequence of [1, 2, 3, 4]) {
            f.offer(sequence);
            seen.push(frame(await f.output.next())?.favicon);
            f.ack(sequence);
        }
        expect(seen).toEqual([favicon, undefined, null, undefined]);
    } finally {
        f.stop();
    }
});
test('a static page remains usable and expected input conflict leaves viewer open', async () => {
    const f = fixture(30, async () => {
        throw conflict('fixture');
    });
    try {
        f.offer(1);
        await f.output.next();
        f.ack(1);
        await tick();
        await tick();
        f.control(1);
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 1, status: 'conflict' });
        expect(f.stream.closed).toBe(false);
        expect(f.actions).toEqual(['click']);
    } finally {
        f.stop();
    }
});
test('missing acknowledgement detaches with a timeout', async () => {
    const f = fixture(20);
    f.offer(1);
    await f.output.next();
    expect(JSON.parse((await f.output.next()).value as string)).toEqual({ type: 'end', version: 1, reason: 'timeout' });
    expect(f.stream.closed).toBe(true);
    expect((await f.output.next()).done).toBe(true);
});
test.each([
    { type: 'ack', version: 1, sequence: 2 },
    { type: 'ack', version: 2, sequence: 1 },
    { type: 'control', version: 1, id: 1, revision: 0, action: { action: 'close', sessionId } },
])('invalid negotiated message detaches: %j', async message => {
    const f = fixture();
    f.offer(1);
    await f.output.next();
    f.send(message);
    expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ type: 'end', reason: 'invalid' });
    expect(f.stream.closed).toBe(true);
    expect(f.actions).toEqual([]);
});
test('relay abort interrupts a static frame wait', async () => {
    const f = fixture();
    const next = f.output.next();
    f.stop();
    await expect(next).rejects.toThrow();
    expect(f.stream.closed).toBe(true);
});
test('ordered controls do not block frame acknowledgements', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const f = fixture(2000, () => gate);
    try {
        f.offer(1);
        await f.output.next();
        f.ack(1);
        f.control(1);
        f.control(2);
        await tick();
        expect(f.actions).toEqual(['click']);
        f.offer(2);
        expect(frame(await f.output.next())?.sequence).toBe(2);
        f.ack(2);
        release();
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 1, status: 'ok' });
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 2, status: 'ok' });
        expect(f.actions).toEqual(['click', 'click']);
    } finally {
        release();
        f.stop();
    }
});

test('a bounded control queue detaches a viewer that floods a blocked action', async () => {
    let release!: () => void;
    const f = fixture(
        2000,
        () =>
            new Promise<void>(resolve => {
                release = resolve;
            })
    );
    try {
        f.offer(1);
        await f.output.next();
        f.ack(1);
        f.control(1);
        await tick();
        for (let id = 2; id <= 17; id++) f.control(id);
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ type: 'end', reason: 'invalid' });
        expect(f.stream.closed).toBe(true);
        expect(f.actions).toEqual(['click']);
    } finally {
        release?.();
        f.stop();
    }
});

afterAll(cleanTempDirs);
test('entry point enforces owner, project existence and browser settings before subscribing', async () => {
    const h = await startHarness();
    const input = new ReadableStream<Uint8Array>();
    const signal = new AbortController().signal;
    try {
        await expect(
            openHostedBrowserStream(
                h.daemon.services,
                memberActor('backend', 'other', new Set([h.personal.id])),
                h.personal.id,
                sessionId,
                input,
                signal
            )
        ).rejects.toMatchObject({ code: 'unauthorized' });
        await expect(
            openHostedBrowserStream(h.daemon.services, LOCAL_OWNER_ACTOR, 'missing', sessionId, input, signal)
        ).rejects.toMatchObject({ code: 'not_found' });
        h.store.db
            .query(
                "INSERT INTO app_settings (key, value) VALUES ('browserEnabled', 'false') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            )
            .run();
        await expect(
            openHostedBrowserStream(h.daemon.services, LOCAL_OWNER_ACTOR, h.personal.id, sessionId, input, signal)
        ).rejects.toMatchObject({ code: 'unavailable' });
    } finally {
        await h.stop();
    }
});

test('cancel bypasses a held control and stale revision without waiting for frame acknowledgement', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    let calls = 0;
    const f = fixture(2000, async () => {
        if (++calls === 1) await gate;
    });
    try {
        f.offer(1);
        await f.output.next();
        f.send({ type: 'control', version: 1, id: 1, revision: 0, action: { action: 'reload', sessionId } });
        await tick();
        f.send({
            type: 'control',
            version: 1,
            id: 2,
            revision: 99,
            action: { action: 'pointer', phase: 'cancel', sessionId },
        });
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 2, status: 'ok' });
        expect(f.actions).toEqual(['reload', 'pointer']);
    } finally {
        release();
        f.stop();
    }
});

test('cancel retires older queued pointer presses while admitting a fresh gesture', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    let calls = 0;
    const f = fixture(2000, async () => {
        if (++calls === 1) await gate;
    });
    const down = { action: 'pointer', phase: 'down', sessionId, x: 0.5, y: 0.5, button: 'left' };
    try {
        f.offer(1);
        await f.output.next();
        f.ack(1);
        f.send({ type: 'control', version: 1, id: 1, revision: 0, action: { action: 'key', key: 'Tab', sessionId } });
        await tick();
        f.send({ type: 'control', version: 1, id: 2, revision: 0, action: down });
        f.send({
            type: 'control',
            version: 1,
            id: 3,
            revision: 0,
            action: { action: 'pointer', phase: 'cancel', sessionId },
        });
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 3, status: 'ok' });
        release();
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 1, status: 'ok' });
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 2, status: 'conflict' });
        expect(f.actions).toEqual(['key', 'pointer']);
        f.send({ type: 'control', version: 1, id: 4, inputEpoch: 1, revision: 0, action: down });
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({ id: 4, status: 'ok' });
        expect(f.actions).toEqual(['key', 'pointer', 'pointer']);
    } finally {
        release();
        f.stop();
    }
});

test('a fenced refusal retires the pipelined tail and admits only fresh explicit input', async () => {
    let refuse = true;
    const f = fixture(2000, async () => {
        if (refuse) throw conflict('fixture');
    });
    const click = (id: number, inputEpoch: number) =>
        f.send({
            type: 'control',
            version: 1,
            id,
            inputEpoch,
            revision: 0,
            action: { action: 'click', sessionId, x: 0.5, y: 0.5 },
        });
    try {
        f.offer(1);
        await f.output.next();
        f.ack(1);
        click(1, 0);
        click(2, 0);
        click(3, 0);
        for (const id of [1, 2, 3])
            expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({
                id,
                status: 'conflict',
                inputEpoch: 1,
            });
        expect(f.actions).toEqual(['click']);
        refuse = false;
        click(4, 1);
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({
            id: 4,
            status: 'ok',
            inputEpoch: 1,
        });
        expect(f.actions).toEqual(['click', 'click']);
    } finally {
        f.stop();
    }
});

test('a page command runs although the input before it was refused', async () => {
    const f = fixture(2000, async revision => {
        if (revision !== 1) throw conflict('fixture');
    });
    const send = (id: number, revision: number, action: object) =>
        f.send({ type: 'control', version: 1, id, inputEpoch: 0, revision, action: { sessionId, ...action } });
    try {
        send(1, 0, { action: 'pointer', phase: 'move', x: 0.5, y: 0.5 });
        send(2, 1, { action: 'reload' });
        send(3, 1, { action: 'viewport', viewport: null, autoSize: { width: 500, height: 600 } });
        const results = [];
        for (let i = 0; i < 3; i++) results.push(JSON.parse((await f.output.next()).value as string).status);
        expect(results).toEqual(['conflict', 'ok', 'ok']);
        expect(f.actions).toEqual(['pointer', 'reload', 'viewport']);
    } finally {
        f.stop();
    }
});

test('the end of a tab reaches a viewer that stopped acknowledging', async () => {
    const f = fixture(60_000);
    try {
        // More frames than go out unacknowledged at first.
        for (let sequence = 1; sequence <= 12; sequence++) {
            f.offer(sequence);
            await tick();
        }
        f.stream.close();
        let last: string | Uint8Array | undefined;
        for (let next = await f.output.next(); !next.done; next = await f.output.next()) last = next.value;
        expect(JSON.parse(last as string)).toMatchObject({ type: 'end', reason: 'unavailable' });
    } finally {
        f.stop();
    }
});

test('fenced cancellation retires queued clicks and stale cancels cannot interrupt a fresh gesture', async () => {
    let release!: () => void;
    let first = true;
    const f = fixture(2000, async () => {
        if (first) {
            first = false;
            await new Promise<void>(resolve => {
                release = resolve;
            });
        }
    });
    const control = (id: number, inputEpoch: number, cancel = false) =>
        f.send({
            type: 'control',
            version: 1,
            id,
            inputEpoch,
            revision: 0,
            action: cancel
                ? { action: 'pointer', phase: 'cancel', sessionId }
                : { action: 'click', sessionId, x: 0.5, y: 0.5 },
        });
    try {
        f.offer(1);
        await f.output.next();
        f.ack(1);
        control(1, 0);
        await tick();
        control(2, 0);
        control(3, 0, true);
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({
            id: 3,
            status: 'ok',
            inputEpoch: 1,
        });
        release();
        await f.output.next();
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({
            id: 2,
            status: 'conflict',
            inputEpoch: 1,
        });
        control(4, 0, true);
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({
            id: 4,
            status: 'conflict',
            inputEpoch: 1,
        });
        control(5, 1);
        expect(JSON.parse((await f.output.next()).value as string)).toMatchObject({
            id: 5,
            status: 'ok',
            inputEpoch: 1,
        });
        expect(f.actions).toEqual(['click', 'pointer', 'click']);
    } finally {
        release?.();
        f.stop();
    }
});
