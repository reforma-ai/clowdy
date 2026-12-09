// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { dictation } from './dictationStore';
import { MicrophoneChooser } from './MicrophoneChooser';
import { microphoneChoice } from './microphoneChoice';
import { openMicrophonePreview } from './microphonePreview';

vi.mock('./microphonePreview', () => ({ openMicrophonePreview: vi.fn() }));
vi.mock('./VoiceWaveform', () => ({ VoiceWaveform: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Chooser = observer(MicrophoneChooser);
let root: Root;
let container: HTMLDivElement;
const source = { access: async () => 'allowed' as const, devices: async () => [], onChange: () => () => undefined };
const render = () => act(async () => root.render(<Chooser microphones={source} />));
const enable = () => act(async () => container.querySelector('button')!.click());
beforeEach(() => {
    vi.mocked(openMicrophonePreview).mockReset();
    microphoneChoice.choose(null);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

it('opens no audio until enabled and closes the preview on device switch and unmount', async () => {
    const first = { close: vi.fn(), level: () => 0.5 };
    const second = { close: vi.fn(), level: () => 0.2 };
    vi.mocked(openMicrophonePreview).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await render();
    expect(openMicrophonePreview).not.toHaveBeenCalled();
    await enable();
    expect(openMicrophonePreview).toHaveBeenCalledWith(undefined);
    await act(async () => microphoneChoice.choose({ id: 'usb', label: 'USB' }));
    expect(first.close).toHaveBeenCalledOnce();
    expect(openMicrophonePreview).toHaveBeenLastCalledWith('usb');
    act(() => root.unmount());
    root = createRoot(container);
    expect(second.close).toHaveBeenCalledOnce();
});

it('closes a microphone which finishes opening after the chooser is removed', async () => {
    let resolve!: (preview: { close: () => void; level: () => number }) => void;
    vi.mocked(openMicrophonePreview).mockReturnValue(
        new Promise(done => {
            resolve = done;
        })
    );
    await render();
    await enable();
    act(() => root.unmount());
    root = createRoot(container);
    const close = vi.fn();
    await act(async () => resolve({ close, level: () => 0 }));
    expect(close).toHaveBeenCalledOnce();
});

it('shows activation failures and allows retry', async () => {
    vi.mocked(openMicrophonePreview).mockRejectedValueOnce(new Error('denied'));
    await render();
    await enable();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    vi.mocked(openMicrophonePreview).mockResolvedValue({ close: vi.fn(), level: () => 0 });
    await enable();
    expect(openMicrophonePreview).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('releases preview as soon as dictation starts and does not restart it automatically', async () => {
    const close = vi.fn();
    vi.mocked(openMicrophonePreview).mockResolvedValue({ close, level: () => 0 });
    await render();
    await enable();
    await act(async () =>
        runInAction(() => {
            dictation.phase = { kind: 'permission' };
        })
    );
    expect(close).toHaveBeenCalled();
    await act(async () =>
        runInAction(() => {
            dictation.phase = { kind: 'idle' };
        })
    );
    expect(openMicrophonePreview).toHaveBeenCalledOnce();
});
