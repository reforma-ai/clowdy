// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

import { openMicrophonePreview } from './microphonePreview';

afterEach(() => vi.unstubAllGlobals());

function setup(fail = false) {
    const stop = vi.fn();
    const close = vi.fn(async () => undefined);
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal(
        'AudioContext',
        class {
            close = close;
            resume = async () => {
                if (fail) throw new Error('audio unavailable');
            };
            createAnalyser = () => ({
                fftSize: 1024,
                getFloatTimeDomainData: (frame: Float32Array) => frame.fill(0.2),
            });
            createMediaStreamSource = () => ({ connect: vi.fn() });
        }
    );
    return { stop, close, getUserMedia };
}

it('analyses the selected input without recording and releases it exactly once', async () => {
    const env = setup();
    const preview = await openMicrophonePreview('usb');
    expect(env.getUserMedia.mock.calls[0]).toEqual([
        { audio: expect.objectContaining({ deviceId: { exact: 'usb' } }), video: false },
    ]);
    expect(preview.level()).toBeGreaterThan(0);
    preview.close();
    preview.close();
    expect(preview.level()).toBe(0);
    expect(env.stop).toHaveBeenCalledOnce();
    expect(env.close).toHaveBeenCalledOnce();
});

it('releases the microphone and audio context when activation fails', async () => {
    const env = setup(true);
    await expect(openMicrophonePreview()).rejects.toThrow('audio unavailable');
    expect(env.stop).toHaveBeenCalledOnce();
    expect(env.close).toHaveBeenCalledOnce();
});

it('previews the system default when the chosen input is gone', async () => {
    const env = setup();
    env.getUserMedia.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'OverconstrainedError' }));
    const preview = await openMicrophonePreview('usb');
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.getUserMedia.mock.calls[1]).toEqual([expect.objectContaining({ video: false })]);
    preview.close();
});
