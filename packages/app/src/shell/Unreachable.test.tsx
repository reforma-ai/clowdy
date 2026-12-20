// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { buttonNamed, press, settle, watching } from '../features/remote/testing';
import { RootStore, RootStoreProvider } from '../stores';
import { Unreachable } from './Unreachable';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Page = watching(Unreachable);

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let onRetry: Mock<() => void>;

async function draw(onUseLocal?: () => void) {
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Page message="no daemon" onRetry={onRetry} onUseLocal={onUseLocal} />
            </RootStoreProvider>
        )
    );
    await settle();
}

const text = () => container.textContent ?? '';

beforeEach(() => {
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onRetry = vi.fn<() => void>();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('the page of a daemon that cannot be reached', () => {
    it('shows Retry and no remote-window switching actions by default', async () => {
        await draw();

        expect(text()).toContain('Cannot reach the daemon');
        expect(text()).toContain('no daemon');
        expect(buttonNamed(container, 'Retry')).toBeDefined();
        expect(buttonNamed(container, 'Use This Mac')).toBeUndefined();
        expect(buttonNamed(container, 'Open environments')).toBeUndefined();

        await press(buttonNamed(container, 'Retry'));

        expect(onRetry).toHaveBeenCalledOnce();
    });

    it('offers Use This Mac when onUseLocal is provided for an unavailable enrolled selection', async () => {
        const onUseLocal = vi.fn();
        await draw(onUseLocal);

        await press(buttonNamed(container, 'Use This Mac'));

        expect(onUseLocal).toHaveBeenCalledOnce();
    });
});
