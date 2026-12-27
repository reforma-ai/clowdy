// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { SettingsLayout } from './SettingsLayout';

const ITEMS = [
    { id: 'appearance', label: 'Appearance', group: 'General' },
    { id: 'chat', label: 'Chat', group: 'General' },
    { id: 'projects', label: 'Projects', group: 'Workspace' },
];

let originalMatchMedia: typeof window.matchMedia;
let host: HTMLDivElement;
let root: Root;

beforeAll(() => {
    originalMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query: string): MediaQueryList => {
        if (!query.includes('prefers-reduced-motion')) {
            return originalMatchMedia(query);
        }

        return {
            matches: true,
            media: query,
            onchange: null,
            addEventListener() {},
            removeEventListener() {},
            addListener() {},
            removeListener() {},
            dispatchEvent: () => false,
        };
    };
});

afterAll(() => {
    window.matchMedia = originalMatchMedia;
});

beforeEach(() => {
    host = document.createElement('div');
    document.body.replaceChildren(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => {
        root.unmount();
    });
    host.remove();
});

describe('SettingsLayout OS reduced motion', () => {
    function renderLayout(selectedId: string, stack: { id: string; label: string }[] = []) {
        act(() => {
            root.render(
                <SettingsLayout items={ITEMS} selectedId={selectedId} stack={stack}>
                    <SettingsLayout.Sidebar title="Settings" />
                    <SettingsLayout.Content>
                        <SettingsLayout.Pane paneKey={selectedId === 'projects' ? 'detail' : undefined}>
                            <div data-testid={`pane-${selectedId}`}>{`Pane ${selectedId}`}</div>
                        </SettingsLayout.Pane>
                        <div data-testid={`body-${selectedId}`}>{`Body ${selectedId}`}</div>
                    </SettingsLayout.Content>
                </SettingsLayout>
            );
        });
    }

    it('unmounts outgoing sections and open panes immediately without MotionConfig when OS prefers reduced motion', () => {
        renderLayout('projects', [{ id: 'detail', label: 'Detail' }]);
        expect(host.querySelector('[data-testid="pane-projects"]')).not.toBeNull();

        renderLayout('chat', []);

        const viewport = host.querySelector('[class*="viewport"]')!;
        expect(viewport.children).toHaveLength(1);
        expect(host.querySelector('[data-exiting]')).toBeNull();
        expect(host.querySelector('[data-testid="pane-projects"]')).toBeNull();
        expect(host.querySelector('[data-testid="body-chat"]')).not.toBeNull();
    });

    it('applies jump highlight cleanly when OS prefers reduced motion', async () => {
        act(() => {
            root.render(
                <SettingsLayout items={ITEMS} defaultSelected="appearance">
                    <SettingsLayout.Sidebar
                        search={{
                            query: 'sleep',
                            onQueryChange: () => {},
                            results: [
                                {
                                    id: 'sleep',
                                    label: 'Sleep mode',
                                    subtitle: 'Chat',
                                    pageId: 'chat',
                                    targetId: 'chat.sleep',
                                },
                            ],
                        }}
                    />
                    <SettingsLayout.Content>
                        <SettingsLayout.Row title="Sleep mode" searchId="chat.sleep" />
                    </SettingsLayout.Content>
                </SettingsLayout>
            );
        });

        const input = host.querySelector('input[type="search"]') as HTMLInputElement;
        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 40));
        });

        expect(
            host.querySelector('[data-settings-search-id="chat.sleep"]')?.hasAttribute('data-settings-search-highlight')
        ).toBe(true);
    });
});
