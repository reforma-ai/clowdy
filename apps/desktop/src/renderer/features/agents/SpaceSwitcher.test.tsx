// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { railLabels } from '../sidePanel/railLabelsPreference';
import { SpaceSwitcher } from './SpaceSwitcher';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const Switcher = observer(SpaceSwitcher);
let container: HTMLDivElement;
let view: Root;
let store: RootStore;

beforeEach(async () => {
    container = document.createElement('div');
    document.body.append(container);
    view = createRoot(container);
    store = new RootStore(new FixtureTransport());
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID, { instant: true });
});

afterEach(() => {
    act(() => view.unmount());
    container.remove();
    store.dispose();
    railLabels.setShown(true);
});

describe('Space switcher', () => {
    it('shows space labels only in normal mode and updates when the mode changes', async () => {
        railLabels.setShown(true);
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher vertical />
                </RootStoreProvider>
            )
        );
        const button = container.querySelector<HTMLButtonElement>('button[aria-label="Clowdy"]')!;
        expect(button.textContent).toBe('Clowdy');
        act(() => railLabels.setShown(false));
        expect(button.textContent).toBe('');
        act(() => railLabels.setShown(true));
        expect(button.textContent).toBe('Clowdy');
    });

    it.each([false, true])('switches spaces in the %s vertical layout', async vertical => {
        await act(async () =>
            view.render(
                <RootStoreProvider value={store}>
                    <Switcher vertical={vertical} />
                </RootStoreProvider>
            )
        );
        expect(store.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        const button = container.querySelector<HTMLButtonElement>('button[aria-label="Clowdy"]')!;
        await act(async () => button.click());
        expect([store.selectedProjectId, button.getAttribute('aria-current')]).toEqual([
            FIXTURE_EMPTY_PROJECT_ID,
            'page',
        ]);
    });
});
