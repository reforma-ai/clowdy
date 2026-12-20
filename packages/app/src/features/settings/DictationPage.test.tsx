// @vitest-environment happy-dom
import { openConfirmModal } from '@clowdy/components/modals';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dictation } from '../chats/dictation/dictationStore';
import { microphoneChoice } from '../chats/dictation/microphoneChoice';
import { named } from './accessibleName';
import { DictationPage } from './DictationPage';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { SpeechBridge, SpeechModelStatus, SpeechState } from '../../bridge/speech';
import type { MicrophoneSource } from '../chats/dictation/microphones';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));

// The babel plugin that makes the app's components observers does not run under Vitest.
const Page = observer(DictationPage);

const MODEL = {
    id: 'parakeet',
    name: 'Parakeet TDT 0.6B v3',
    credit: 'NVIDIA, CC BY 4.0',
    url: 'https://example.com/model',
    size: 670_000_000,
};

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let emit: (state: SpeechState) => void;
let bridge: SpeechBridge & { [Key in keyof SpeechBridge]: ReturnType<typeof vi.fn> };

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = (target: Element) =>
    act(async () => {
        const pointer = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };
        target.dispatchEvent(new PointerEvent('pointerdown', pointer));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', pointer));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        item => (item.getAttribute('aria-label') ?? item.textContent) === label
    );
const text = () => container.textContent ?? '';

function source(list: 'locked' | MediaDeviceInfo[]): MicrophoneSource {
    return {
        access: async () => (list === 'locked' ? 'other' : 'allowed'),
        devices: async () => (list === 'locked' ? [] : list),
        onChange: () => () => undefined,
    };
}

const usb = { kind: 'audioinput', deviceId: 'usb', label: 'USB Microphone', groupId: 'g' } as MediaDeviceInfo;

async function render(install: SpeechModelStatus, microphones: MicrophoneSource = source('locked')) {
    const listeners = new Set<(state: SpeechState) => void>();

    bridge = {
        state: vi.fn(async () => ({ model: MODEL, install })),
        onChange: vi.fn((listener: (state: SpeechState) => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        }),
        install: vi.fn(async () => undefined),
        cancelInstall: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
        requestMicrophone: vi.fn(async () => 'granted' as const),
        transcribe: vi.fn(async () => ''),
        cancelTranscription: vi.fn(async () => undefined),
    };
    emit = state => {
        for (const listener of listeners) listener(state);
    };
    stop = dictation.start(bridge);
    await settle();
    await act(async () => root.render(<Page microphones={microphones} />));
    await settle();
}

beforeEach(() => {
    localStorage.clear();
    microphoneChoice.choose(null);
    vi.mocked(openConfirmModal).mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    Reflect.deleteProperty(window, 'desktop');
    act(() => root.unmount());
    stop();
    container.remove();
});

describe('DictationPage', () => {
    it('shows macOS microphone access inline with its status and settings button', async () => {
        const open = vi.fn().mockResolvedValue(undefined);
        const status = vi.fn().mockResolvedValue({ accessibility: 'unknown', screen: 'unknown', microphone: 'denied' });
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { platform: 'darwin', systemAccess: { open, status } },
        });
        await render({ status: 'missing' }, source('locked'));
        expect(text()).toContain('Lets voice dictation record audio on this computer');
        expect(container.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');
        await press(button('Open Microphone settings')!);
        expect(open).toHaveBeenCalledWith('microphone');
    });

    it('offers the download with the size and the local-only promise, and asks for no microphone', async () => {
        const getUserMedia = vi.fn();

        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
        await render({ status: 'missing' });

        expect(text()).toContain('audio is never sent anywhere');
        expect(text()).toContain('Parakeet TDT 0.6B v3');
        expect(text()).toContain('Not downloaded');
        expect(text()).toContain('670 MB download');

        await press(button('Download')!);

        expect(bridge.install).toHaveBeenCalledOnce();
        expect(bridge.requestMicrophone).not.toHaveBeenCalled();
        expect(getUserMedia).not.toHaveBeenCalled();
    });

    it('shows the progress of a download, which can be cancelled', async () => {
        await render({ status: 'downloading', received: 335_000_000, total: 670_000_000 });

        expect(text()).toContain('50% (335 MB of 670 MB)');
        expect(container.querySelector('[role="progressbar"]')).not.toBeNull();

        await press(button('Cancel download')!);

        expect(bridge.cancelInstall).toHaveBeenCalledOnce();
    });

    it('says why the download failed and retries it', async () => {
        await render({ status: 'failed', detail: "Couldn't reach the server" });

        expect(container.querySelector('[role="alert"]')?.textContent).toBe("Couldn't reach the server");

        await press(button('Retry')!);

        expect(bridge.install).toHaveBeenCalledOnce();
    });

    it('removes an installed model only after the confirmation', async () => {
        await render({ status: 'ready' });

        expect(text()).toContain('Installed');
        expect(text()).toContain('670 MB on this computer');

        await press(button('Remove model')!);

        expect(bridge.remove).not.toHaveBeenCalled();
        expect(openConfirmModal).toHaveBeenCalledOnce();

        const options = vi.mocked(openConfirmModal).mock.calls[0]![0] as OpenConfirmModalOptions;

        expect(options).toMatchObject({ confirmLabel: 'Remove model', destructive: true });
        expect(String(options.message)).toContain('Parakeet TDT 0.6B v3 (670 MB)');

        await act(async () => options.onConfirm());

        expect(bridge.remove).toHaveBeenCalledOnce();
    });

    it('follows the model state as it changes', async () => {
        await render({ status: 'ready' });
        await act(async () => emit({ model: MODEL, install: { status: 'missing' } }));

        expect(button('Download')).toBeDefined();
        expect(button('Remove model')).toBeUndefined();
    });

    it('lists no microphones before the system allows one', async () => {
        await render({ status: 'ready' }, source('locked'));
        expect(bridge.requestMicrophone).not.toHaveBeenCalled();

        await press(named(container, 'button', 'Input device')!);
        expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(1);
        expect(bridge.requestMicrophone).toHaveBeenCalledOnce();
        expect(named(container, 'button', 'Input device')?.textContent).toContain('System default');
    });

    it('saves the chosen microphone and says when it is unplugged', async () => {
        await render({ status: 'ready' }, source([usb]));
        await press(named(container, 'button', 'Input device')!);
        await press(
            [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
                item => item.textContent === 'USB Microphone'
            )!
        );
        await settle();

        expect(microphoneChoice.chosen).toEqual({ id: 'usb', label: 'USB Microphone' });

        act(() => root.unmount());
        root = createRoot(container);
        await act(async () => root.render(<Page microphones={source([])} />));
        await settle();

        expect(named(container, 'button', 'Input device')?.textContent).toContain('USB Microphone');
        await press(named(container, 'button', 'Input device')!);
        expect(
            [...document.body.querySelectorAll('[role="option"]')].some(
                item => item.getAttribute('aria-disabled') === 'true'
            )
        ).toBe(true);
    });
});
