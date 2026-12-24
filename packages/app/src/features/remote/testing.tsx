import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { type Mock, vi } from 'vitest';

import type { RemoteBridge, RemoteEnvironment, RemoteState, RemoteStatus } from '../../bridge/remote';

/** What the tests of the remote UI share: a bridge whose methods are spies and whose changes a test sends, and the helpers of a page drawn in happy-dom. */

export const BUILD: RemoteEnvironment = {
    id: 'env_build',
    name: 'Build server',
    host: 'build.example.com',
    user: 'deploy',
    port: 22,
};

export const LAB: RemoteEnvironment = {
    id: 'env_lab',
    name: 'Home lab',
    host: '192.168.1.40',
    user: 'max',
    port: 2222,
};

export const stateOf = (id: string | null, status: RemoteStatus = { state: 'idle' }): RemoteState => ({
    environments: [BUILD, LAB],
    statuses: id && status.state !== 'idle' ? { [id]: status } : {},
});

export interface MockBridge extends RemoteBridge {
    state: Mock<RemoteBridge['state']>;
    save: Mock<RemoteBridge['save']>;
    remove: Mock<RemoteBridge['remove']>;
    connect: Mock<RemoteBridge['connect']>;
    disconnect: Mock<RemoteBridge['disconnect']>;
    trust: Mock<RemoteBridge['trust']>;
    install: Mock<RemoteBridge['install']>;
    checkInstall: Mock<RemoteBridge['checkInstall']>;
    checkUpdate: Mock<RemoteBridge['checkUpdate']>;
    serverAutoUpdate: Mock<RemoteBridge['serverAutoUpdate']>;
    update: Mock<RemoteBridge['update']>;
    uninstall: Mock<RemoteBridge['uninstall']>;
    /** Sends a state to everything that listens, as the main process does. */
    send: (state: RemoteState) => void;
}

export function mockBridge(initial: RemoteState): MockBridge {
    const listeners = new Set<(state: RemoteState) => void>();
    const bridge = {
        state: vi.fn(async () => initial),
        save: vi.fn(async (input: Parameters<RemoteBridge['save']>[0]) => ({ ...input, id: input.id ?? 'env_new' })),
        remove: vi.fn(async () => undefined),
        connect: vi.fn(async () => undefined),
        disconnect: vi.fn(async () => undefined),
        trust: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        checkUpdate: vi.fn(async () => ({ version: 1, available: false })),
        serverAutoUpdate: vi.fn(async () => null),
        update: vi.fn(async () => undefined),
        uninstall: vi.fn(async () => undefined),
        checkInstall: vi.fn(async () => undefined),
        onChange: vi.fn((listener: (state: RemoteState) => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        }),
        send: (state: RemoteState) => act(() => listeners.forEach(listener => listener(state))),
    };

    return bridge as unknown as MockBridge;
}

/** The babel plugin that makes the app's components observers does not run under Vitest: `observer` stands in for it. */
export const watching = observer;

export const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });

/** A press of a React Aria button, as a pointer makes it. */
export const press = async (target: Element | null | undefined) => {
    if (!target) throw new Error('Nothing to press');

    await act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
};

/** The button named `name` (its text or its label) under `within`. */
export const buttonNamed = (within: ParentNode, name: string): HTMLButtonElement | undefined =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent?.trim() === name || button.getAttribute('aria-label') === name
    );

/** Types into a text field, as a person does. */
export const type = (input: HTMLInputElement, value: string) =>
    act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
