import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { registerClipboardWriter, writeClipboardText } from '../src/clipboard';

const writeText = vi.fn(async (_text: string) => undefined);
let unregister: () => void = () => undefined;

beforeEach(() => vi.stubGlobal('navigator', { clipboard: { writeText } }));

afterEach(() => {
    unregister();
    writeText.mockReset();
    vi.unstubAllGlobals();
});

it('writes with the browser by default', async () => {
    await writeClipboardText('ABCD');
    expect(writeText).toHaveBeenCalledExactlyOnceWith('ABCD');
});

it('prefers the registered writer', async () => {
    const native = vi.fn(async () => undefined);
    unregister = registerClipboardWriter(native);
    await writeClipboardText('ABCD');

    expect(native).toHaveBeenCalledExactlyOnceWith('ABCD');
    expect(writeText).not.toHaveBeenCalled();
});

it('tries the browser when the registered writer fails, and rejects when both do', async () => {
    unregister = registerClipboardWriter(() => Promise.reject(new Error('Denied')));
    await writeClipboardText('ABCD');
    expect(writeText).toHaveBeenCalledOnce();

    writeText.mockRejectedValueOnce(new Error('Not focused'));
    await expect(writeClipboardText('ABCD')).rejects.toThrow('Not focused');
});
