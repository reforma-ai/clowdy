import { expect, test } from 'bun:test';

import {
    TunnelSocketBridge,
    tunnelFrame as terminalFrame,
    tunnelFrames as terminalFrames,
    isValidTerminalInput as terminalInput,
} from '../src/backend/workspace/socket';

test('terminal framing preserves split text and binary and rejects malformed or oversized input', async () => {
    const binary = new Uint8Array([0, 255, 128, 13]);
    const text = JSON.stringify({ type: 'resize', cols: 80, rows: 24 });
    const first = terminalFrame(text);
    const second = terminalFrame(binary);
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(first.slice(0, 3));
            c.enqueue(first.slice(3));
            c.enqueue(second);
            c.close();
        },
    });
    const result = [];
    for await (const frame of terminalFrames(stream)) result.push(frame);
    expect(result).toEqual([text, binary]);
    expect(terminalInput(text)).toBe(true);
    expect(terminalInput(binary)).toBe(true);
    expect(terminalInput(new Uint8Array(65537))).toBe(false);
    expect(terminalInput('{"type":"resize","cols":501,"rows":24}')).toBe(false);
    expect(terminalInput('{"type":"command","command":"sh"}')).toBe(false);
    const broken = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new Uint8Array([1, 255, 255, 255, 255]));
            c.close();
        },
    });
    await expect(
        (async () => {
            for await (const frame of terminalFrames(broken)) void frame;
        })()
    ).rejects.toThrow();
});

test('TunnelSocketBridge handles 1–4 MiB interactive frames and pauses on output backpressure until drain', async () => {
    const bridge = new TunnelSocketBridge('interactive');
    const bigInput = JSON.stringify({ v: 1, type: 'request', payload: 'x'.repeat(1_500_000) });
    bridge.message(bigInput);
    const decoded: (string | Uint8Array)[] = [];
    const readInput = (async () => {
        for await (const frame of terminalFrames(bridge.input)) {
            decoded.push(frame);
            break;
        }
    })();
    await readInput;
    expect(decoded).toEqual([bigInput]);

    const bigOutput = 'y'.repeat(1_600_000);
    const secondOutput = 'after-drain';
    const outputStream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(terminalFrame(bigOutput));
            c.enqueue(terminalFrame(secondOutput));
            c.close();
        },
    });
    const sent: (string | Uint8Array)[] = [];
    let buffered = 0;
    let closedCode: number | undefined;
    const openDone = bridge.open(
        {
            send(data) {
                sent.push(data);
                if (sent.length === 1) {
                    buffered = 1_600_000;
                    return -1;
                }
                return typeof data === 'string' ? data.length : data.length;
            },
            close(code) {
                closedCode = code;
            },
            getBufferedAmount: () => buffered,
        },
        new Response(outputStream)
    );

    // Wait briefly: first frame is sent, second waits for drain without closing the bridge.
    await Bun.sleep(20);
    expect(sent).toEqual([bigOutput]);
    expect(closedCode).toBeUndefined();

    buffered = 0;
    bridge.drain();
    await openDone;
    expect(sent).toEqual([bigOutput, secondOutput]);
    expect(closedCode).toBe(1001);
});
