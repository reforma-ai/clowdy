import { expect, test } from 'bun:test';

import {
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
