// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { backLayerCount, closeTopBackLayer } from '@clowdy/lib/backLayers';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsLayout, useSettingsLayout } from './SettingsLayout';

const ITEMS = [
    { id: 'general', label: 'General' },
    { id: 'security', label: 'Security' },
];

let host: HTMLDivElement;
let root: Root;

function buttonNamed(name: string) {
    const button = [...host.querySelectorAll('button')].find(
        item => (item.getAttribute('aria-label') ?? item.textContent) === name
    );

    if (!button) {
        throw new Error(`Missing button ${name}`);
    }

    return button;
}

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

describe('SettingsLayout.Card', () => {
    it('divides rows by default and allows opting out', () => {
        act(() =>
            root.render(
                <>
                    <SettingsLayout.Card data-testid="default-card">
                        <SettingsLayout.Row title="First" />
                        <SettingsLayout.Row title="Second" />
                    </SettingsLayout.Card>
                    <SettingsLayout.Card divided={false} data-testid="undivided-card">
                        <SettingsLayout.Row title="First" />
                        <SettingsLayout.Row title="Second" />
                    </SettingsLayout.Card>
                </>
            )
        );
        expect(host.querySelector('[data-testid="default-card"]')?.hasAttribute('data-divided')).toBe(true);
        expect(host.querySelector('[data-testid="undivided-card"]')?.hasAttribute('data-divided')).toBe(false);
    });
});

describe('SettingsLayout as a window the host holds', () => {
    const GROUPED = [
        { id: 'appearance', label: 'Appearance', group: 'General' },
        { id: 'chat', label: 'Chat', group: 'General' },
        { id: 'projects', label: 'Projects', group: 'Workspace' },
    ];

    function Controls() {
        const { select, push, pop, rename, reset } = useSettingsLayout();

        return (
            <div>
                <button type="button" onClick={() => select('chat')}>
                    Choose chat
                </button>
                <button type="button" onClick={() => push({ id: 'one', label: 'One' })}>
                    Push
                </button>
                <button
                    type="button"
                    onClick={() => {
                        push({ id: 'two', label: 'Two' });
                        rename('two', 'Second');
                    }}
                >
                    Push and rename
                </button>
                <button type="button" onClick={pop}>
                    Pop
                </button>
                <button type="button" onClick={reset}>
                    Reset
                </button>
            </div>
        );
    }

    function draw(
        props: Partial<React.ComponentProps<typeof SettingsLayout>> = {},
        content: React.ReactNode = <Controls />
    ) {
        act(() => {
            root.render(
                <SettingsLayout items={GROUPED} {...props}>
                    <SettingsLayout.Sidebar title="Settings" />
                    <SettingsLayout.Content>{content}</SettingsLayout.Content>
                </SettingsLayout>
            );
        });
    }

    const options = () => [...host.querySelectorAll('[role="option"]')].map(option => option.textContent);
    const selectedOption = () => host.querySelector('[role="option"][aria-selected="true"]')?.textContent;

    it('puts the items under the headings of their groups, in order', () => {
        draw();

        expect(options()).toEqual(['Appearance', 'Chat', 'Projects']);
        expect(host.textContent).toContain('General');
        expect(host.textContent).toContain('Workspace');
        expect(host.textContent!.indexOf('General')).toBeLessThan(host.textContent!.indexOf('Appearance'));
        expect(host.textContent!.indexOf('Workspace')).toBeGreaterThan(host.textContent!.indexOf('Chat'));
        expect(host.textContent!.indexOf('Workspace')).toBeLessThan(host.textContent!.indexOf('Projects'));
    });

    it('keeps a list with no groups flat, with no headings of its own', () => {
        draw({ items: ITEMS });

        expect(options()).toEqual(['General', 'Security']);
        expect(host.querySelectorAll('[role="group"]')).toHaveLength(0);
    });

    it('shows the section it is given and only asks for another one, until the host gives it', () => {
        const onSelectedChange = vi.fn();

        draw({ selectedId: 'projects', onSelectedChange });

        expect(selectedOption()).toBe('Projects');

        act(() => {
            buttonNamed('Choose chat').click();
        });

        expect(onSelectedChange).toHaveBeenCalledExactlyOnceWith('chat');
        expect(selectedOption()).toBe('Projects');

        draw({ selectedId: 'chat', onSelectedChange });

        expect(selectedOption()).toBe('Chat');
    });

    it('tells the host the stack that each change makes, builds a rename on the push before it, and shows the stack it is given', () => {
        const onStackChange = vi.fn();

        draw({ stack: [], onStackChange });

        act(() => {
            buttonNamed('Push and rename').click();
        });

        expect(onStackChange).toHaveBeenCalledTimes(2);
        expect(onStackChange).toHaveBeenLastCalledWith([{ id: 'two', label: 'Second' }]);
        // The host has not given it yet.
        expect(host.textContent).not.toContain('Second');

        draw({ stack: [{ id: 'two', label: 'Second' }], onStackChange });

        expect(host.textContent).toContain('Second');

        act(() => {
            buttonNamed('Pop').click();
        });

        expect(onStackChange).toHaveBeenLastCalledWith([]);

        act(() => {
            buttonNamed('Reset').click();
        });

        expect(onStackChange).toHaveBeenLastCalledWith([]);
    });

    it('clears the stack when another section is chosen, and says nothing of a stack that is empty already', () => {
        const onStackChange = vi.fn();

        draw({ selectedId: 'projects', onSelectedChange: vi.fn(), stack: [], onStackChange });

        act(() => {
            buttonNamed('Choose chat').click();
        });

        expect(onStackChange).not.toHaveBeenCalled();

        draw({
            selectedId: 'projects',
            onSelectedChange: vi.fn(),
            stack: [{ id: 'one', label: 'One' }],
            onStackChange,
        });

        act(() => {
            buttonNamed('Choose chat').click();
        });

        expect(onStackChange).toHaveBeenCalledExactlyOnceWith([]);
    });

    it('works without the host holding anything: the layout holds the section and the stack itself', () => {
        draw();

        act(() => {
            buttonNamed('Choose chat').click();
        });

        expect(selectedOption()).toBe('Chat');

        act(() => {
            buttonNamed('Push').click();
        });

        expect(host.textContent).toContain('One');
    });

    it('draws what a section is for in the header under the title, outside the content that moves', () => {
        draw({}, <SettingsLayout.Intro>How it looks</SettingsLayout.Intro>);

        const description = host.querySelector('[class*="description"]')!;

        expect(description.textContent).toBe('How it looks');
        expect(host.querySelector('[class*="header"]')!.contains(description)).toBe(true);
        expect(host.querySelector('[class*="viewport"]')!.textContent).not.toContain('How it looks');
    });

    it("draws only the top layer's line: the page's while no pane is open over it, and the pane's while it is the last of the stack", () => {
        function Page() {
            return (
                <>
                    <SettingsLayout.Intro>The page</SettingsLayout.Intro>
                    <SettingsLayout.Pane paneKey="one">
                        <SettingsLayout.Intro>The pane</SettingsLayout.Intro>
                    </SettingsLayout.Pane>
                </>
            );
        }

        const description = () => host.querySelector('[class*="description"]')?.textContent;

        draw({ stack: [] }, <Page />);
        expect(description()).toBe('The page');

        draw({ stack: [{ id: 'one', label: 'One' }] }, <Page />);
        expect(description()).toBe('The pane');

        draw({ stack: [] }, <Page />);
        expect(description()).toBe('The page');
    });

    it('is a plain line where it stands when there is no layout around it', () => {
        act(() => {
            root.render(<SettingsLayout.Intro>Alone</SettingsLayout.Intro>);
        });

        expect(host.textContent).toBe('Alone');
    });
});

describe('SettingsLayout section motion', () => {
    const ITEMS_FOR_MOTION = [
        { id: 'appearance', label: 'Appearance', group: 'General' },
        { id: 'chat', label: 'Chat', group: 'General' },
        { id: 'projects', label: 'Projects', group: 'Workspace' },
    ];

    const settle = (ms: number) =>
        act(async () => {
            await new Promise(resolve => setTimeout(resolve, ms));
        });

    function parseTranslateY(element: Element): number {
        const transform = (element as HTMLElement).style.transform;
        const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(transform);

        if (match) {
            return Number(match[1]);
        }

        if (transform === 'none') {
            return 0;
        }

        throw new Error(`Expected numeric translateY in transform, got: "${transform}"`);
    }

    function renderMotionLayout(
        selectedId: string,
        stack: { id: string; label: string }[] = [],
        renderBody: (id: string) => React.ReactNode = id => (
            <>
                <SettingsLayout.Intro>{`Intro ${id}`}</SettingsLayout.Intro>
                <div data-testid={`body-${id}`}>{`Body ${id}`}</div>
            </>
        )
    ) {
        act(() => {
            root.render(
                <SettingsLayout items={ITEMS_FOR_MOTION} selectedId={selectedId} stack={stack}>
                    <SettingsLayout.Sidebar title="Settings" />
                    <SettingsLayout.Content>{renderBody(selectedId)}</SettingsLayout.Content>
                </SettingsLayout>
            );
        });
    }

    function sectionLayers() {
        const viewport = host.querySelector('[class*="viewport"]');
        return viewport ? [...viewport.children].filter(el => el.querySelector('[data-testid^="body-"]') !== null) : [];
    }

    function paneLayers() {
        const viewport = host.querySelector('[class*="viewport"]');
        return viewport ? [...viewport.children].filter(el => el.querySelector('[data-testid^="pane-"]') !== null) : [];
    }

    it('glides exiting and entering sections in sidebar direction, marks exiting inert, and unmounts after exit', async () => {
        renderMotionLayout('appearance');
        renderMotionLayout('chat');

        await settle(40);

        const layersDown = sectionLayers();
        const exitingDown = layersDown.find(el => el.hasAttribute('data-exiting'))!;
        const enteringDown = layersDown.find(el => !el.hasAttribute('data-exiting'))!;

        expect(layersDown).toHaveLength(2);
        expect(exitingDown).toBeDefined();
        expect(enteringDown).toBeDefined();
        expect(exitingDown.hasAttribute('inert')).toBe(true);
        expect(enteringDown.hasAttribute('inert')).toBe(false);
        expect(parseTranslateY(exitingDown)).toBeLessThan(0);
        expect(parseTranslateY(enteringDown)).toBeGreaterThan(0);

        await settle(260);
        expect(sectionLayers()).toHaveLength(1);
        expect(host.querySelector('[data-testid="body-chat"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="body-appearance"]')).toBeNull();

        renderMotionLayout('projects');
        await settle(260);
        renderMotionLayout('appearance');

        await settle(40);

        const layersUp = sectionLayers();
        const exitingUp = layersUp.find(el => el.hasAttribute('data-exiting'))!;
        const enteringUp = layersUp.find(el => !el.hasAttribute('data-exiting'))!;

        expect(parseTranslateY(exitingUp)).toBeGreaterThan(0);
        expect(parseTranslateY(enteringUp)).toBeLessThan(0);
    });

    it('handles rapid A -> B -> A switching and settles with a single active layer', async () => {
        renderMotionLayout('appearance');
        renderMotionLayout('chat');
        await settle(40);
        renderMotionLayout('appearance');
        await settle(40);

        const activeLayer = sectionLayers().find(el => !el.hasAttribute('data-exiting'));
        expect(activeLayer?.textContent).toContain('Body appearance');

        await settle(260);
        expect(sectionLayers()).toHaveLength(1);
        expect(host.querySelector('[data-testid="body-appearance"]')).not.toBeNull();
    });

    it('cross-fades an open pane out vertically with its exiting section while keeping only the incoming Intro', async () => {
        const renderWithPane = (id: string) => (
            <>
                <SettingsLayout.Intro>{`Intro ${id}`}</SettingsLayout.Intro>
                <SettingsLayout.Pane paneKey={id === 'projects' ? 'detail' : undefined}>
                    <SettingsLayout.Intro>{`Pane Intro ${id}`}</SettingsLayout.Intro>
                    <div data-testid={`pane-${id}`}>{`Pane ${id}`}</div>
                </SettingsLayout.Pane>
                <div data-testid={`body-${id}`}>{`Body ${id}`}</div>
            </>
        );

        renderMotionLayout('projects', [{ id: 'detail', label: 'Detail' }], renderWithPane);
        expect(host.querySelector('[data-testid="pane-projects"]')).not.toBeNull();

        renderMotionLayout('chat', [], renderWithPane);
        await settle(40);

        const description = host.querySelector('[class*="description"]')!;
        const exitingPane = paneLayers().find(el => el.hasAttribute('data-exiting'))!;

        expect(description.textContent).toBe('Intro chat');
        expect(exitingPane).toBeDefined();
        expect(exitingPane.hasAttribute('inert')).toBe(true);
        expect((exitingPane as HTMLElement).style.transform).not.toContain('translateX(32px)');
        expect(parseTranslateY(exitingPane)).toBeGreaterThan(0);

        await settle(260);
        expect(host.querySelector('[data-testid="pane-projects"]')).toBeNull();
        expect(paneLayers()).toHaveLength(0);
    });
});

describe('SettingsLayout sidebar search and jump highlight', () => {
    const SEARCH_ITEMS = [
        { id: 'appearance', label: 'Appearance', group: 'General' },
        { id: 'chat', label: 'Chat', group: 'General' },
    ];

    const RESULTS = [
        { id: 'res-sleep', label: 'Sleep mode', subtitle: 'Chat', pageId: 'chat', targetId: 'chat.sleep-mode' },
        {
            id: 'res-theme',
            label: 'Color theme',
            subtitle: 'Appearance',
            pageId: 'appearance',
            targetId: 'appearance.theme',
        },
    ];

    function SearchHarness({ onParentEscape }: { onParentEscape?: () => void }) {
        const [query, setQuery] = useState('');
        const [selectedId, setSelectedId] = useState('appearance');
        const filtered = query.trim()
            ? RESULTS.filter(item =>
                  `${item.label} ${item.subtitle}`.toLowerCase().includes(query.trim().toLowerCase())
              )
            : [];

        return (
            <div
                onKeyDown={event => {
                    if (event.key === 'Escape') {
                        onParentEscape?.();
                    }
                }}
            >
                <SettingsLayout items={SEARCH_ITEMS} selectedId={selectedId} onSelectedChange={setSelectedId}>
                    <SettingsLayout.Sidebar
                        search={{
                            query,
                            onQueryChange: setQuery,
                            results: filtered,
                            placeholder: 'Search settings',
                            emptyLabel: 'Nothing found',
                        }}
                    />
                    <SettingsLayout.Content>
                        {selectedId === 'appearance' ? (
                            <SettingsLayout.Section title="Theme" searchId="appearance.theme">
                                <SettingsLayout.Row title="Color theme" />
                            </SettingsLayout.Section>
                        ) : (
                            <SettingsLayout.Section title="Sleep">
                                <SettingsLayout.Row title="Sleep mode" searchId="chat.sleep-mode" />
                            </SettingsLayout.Section>
                        )}
                    </SettingsLayout.Content>
                </SettingsLayout>
            </div>
        );
    }

    it('renders stacked results, stops Escape from closing modal while clearing query, and highlights jumped row', async () => {
        const onParentEscape = vi.fn();

        act(() => {
            root.render(<SearchHarness onParentEscape={onParentEscape} />);
        });

        const input = host.querySelector('input[type="search"]') as HTMLInputElement;
        expect(input).not.toBeNull();

        act(() => {
            const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setVal.call(input, 'sleep');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        const options = [...host.querySelectorAll('[role="option"]')];
        expect(options).toHaveLength(1);
        expect(options[0]!.textContent).toContain('Sleep mode');
        expect(options[0]!.textContent).toContain('Chat');

        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });

        const targetRow = host.querySelector('[data-settings-search-id="chat.sleep-mode"]');
        expect(targetRow).not.toBeNull();
        expect(targetRow?.hasAttribute('data-settings-search-highlight')).toBe(true);

        // Escape clears the non-empty query without bubbling to the outer dialog.
        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });

        expect(input.value).toBe('');
        expect(onParentEscape).not.toHaveBeenCalled();

        // Escape on an empty query bubbles normally.
        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        expect(onParentEscape).toHaveBeenCalledTimes(1);
    });

    it('shows the empty label with role status, supports ArrowDown/Escape on results, and highlights clicked targets', async () => {
        const onParentEscape = vi.fn();

        act(() => {
            root.render(<SearchHarness onParentEscape={onParentEscape} />);
        });

        const input = host.querySelector('input[type="search"]') as HTMLInputElement;
        const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        const sidebarBody = host.querySelector('[class*="sidebarBody"]') as HTMLElement;
        sidebarBody.scrollTop = 120;

        act(() => {
            setVal.call(input, 'zzzzzz');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        expect(sidebarBody.scrollTop).toBe(0);
        expect(host.querySelectorAll('[role="option"]')).toHaveLength(0);
        expect(host.querySelector('[class*="sidebarEmpty"][role="status"]')?.textContent).toBe('Nothing found');

        act(() => {
            setVal.call(input, 'sleep');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        // IME composition Enter does not trigger activation.
        act(() => {
            const composing = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
            Object.defineProperty(composing, 'isComposing', { value: true });
            input.dispatchEvent(composing);
        });
        expect(host.querySelector('[data-settings-search-id="chat.sleep-mode"]')).toBeNull();

        act(() => {
            setVal.call(input, 'theme');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        });

        expect(document.activeElement?.getAttribute('role')).toBe('option');

        // Clicking a result option directly triggers navigation and highlights the target row.
        const themeOption = host.querySelector('[role="option"]') as HTMLElement;
        act(() => {
            themeOption.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            themeOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            themeOption.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            themeOption.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            themeOption.click();
        });

        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });

        expect(
            host
                .querySelector('[data-settings-search-id="appearance.theme"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(true);

        // Escape while focused on a search result clears the query without closing the modal and refocuses input.
        act(() => {
            themeOption.focus();
            themeOption.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });

        expect(input.value).toBe('');
        expect(document.activeElement).toBe(input);
        expect(onParentEscape).not.toHaveBeenCalled();
    });

    it('does not replay a jump on page revisit, pops uncontrolled subpanes, and handles slow async rows', async () => {
        function SlowAndPaneHarness({ showSlowRow }: { showSlowRow: boolean }) {
            const [query, setQuery] = useState('sleep');

            return (
                <SettingsLayout items={SEARCH_ITEMS} defaultSelected="appearance">
                    <SettingsLayout.Sidebar
                        search={{
                            query,
                            onQueryChange: setQuery,
                            results: RESULTS,
                        }}
                    />
                    <SettingsLayout.Content>
                        <Body showSlowRow={showSlowRow} />
                    </SettingsLayout.Content>
                </SettingsLayout>
            );
        }

        function Body({ showSlowRow }: { showSlowRow: boolean }) {
            const { selectedId, select, push } = useSettingsLayout();
            return (
                <>
                    <button type="button" onClick={() => push({ id: 'sub', label: 'Sub' })}>
                        Open subpane
                    </button>
                    <button type="button" onClick={() => select('appearance')}>
                        Go appearance
                    </button>
                    <button type="button" onClick={() => select('chat')}>
                        Go chat
                    </button>
                    <SettingsLayout.Pane paneKey="sub">
                        <div data-testid="subpane">Subpane</div>
                    </SettingsLayout.Pane>
                    {selectedId === 'chat' && showSlowRow ? (
                        <SettingsLayout.Row title="Sleep mode" searchId="chat.sleep-mode" />
                    ) : (
                        <SettingsLayout.Row title="Color theme" searchId="appearance.theme" />
                    )}
                </>
            );
        }

        act(() => {
            root.render(<SlowAndPaneHarness showSlowRow={false} />);
        });

        const input = host.querySelector('input[type="search"]') as HTMLInputElement;
        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

        // Slow row appears after >1s (1150ms) and still highlights via MutationObserver.
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 1150));
            root.render(<SlowAndPaneHarness showSlowRow={true} />);
            await new Promise(resolve => setTimeout(resolve, 50));
        });

        expect(
            host
                .querySelector('[data-settings-search-id="chat.sleep-mode"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(true);

        // Revisiting the page later does NOT replay the old highlight.
        act(() => {
            buttonNamed('Go appearance').click();
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });
        act(() => {
            buttonNamed('Go chat').click();
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });
        expect(
            host
                .querySelector('[data-settings-search-id="chat.sleep-mode"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(false);

        // Jumping to a same-page result while an uncontrolled subpane is open pops the subpane and highlights the row.
        act(() => {
            buttonNamed('Open subpane').click();
        });
        expect(host.querySelector('[data-testid="subpane"]')).not.toBeNull();

        act(() => {
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });

        expect(
            host
                .querySelector('[data-settings-search-id="chat.sleep-mode"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(true);
    });
});

describe('SettingsLayout compact navigation', () => {
    let compact: boolean;
    let media: MediaQueryList;

    beforeEach(() => {
        compact = true;
        media = Object.assign(new EventTarget(), {
            get matches() {
                return compact;
            },
            media: COMPACT_SCREEN_QUERY,
        }) as MediaQueryList;
        Object.defineProperty(media, 'matches', { get: () => compact });
        const original = window.matchMedia.bind(window);
        vi.spyOn(window, 'matchMedia').mockImplementation(query =>
            query === COMPACT_SCREEN_QUERY ? media : original(query)
        );
    });

    afterEach(() => vi.restoreAllMocks());

    function Body() {
        const { push } = useSettingsLayout();
        return (
            <>
                <input aria-label="Draft" defaultValue="" />
                <button type="button" onClick={() => push({ id: 'detail', label: 'Detail' })}>
                    Open detail
                </button>
            </>
        );
    }

    function Harness({ search = false }: { search?: boolean }) {
        const [pageShown, setPageShown] = useState(false);
        return (
            <SettingsLayout items={ITEMS} pageShown={pageShown} onPageShownChange={setPageShown}>
                <SettingsLayout.Sidebar
                    className="compact-test-sidebar"
                    search={
                        search
                            ? {
                                  query: 'security',
                                  onQueryChange: () => {},
                                  results: [
                                      { id: 'result', label: 'Result', subtitle: 'Security', pageId: 'security' },
                                  ],
                                  onSelectResult: () => {},
                              }
                            : undefined
                    }
                />
                <SettingsLayout.Content className="compact-test-content">
                    <Body />
                </SettingsLayout.Content>
            </SettingsLayout>
        );
    }

    const sidebar = () => host.querySelector('.compact-test-sidebar') as HTMLElement;
    const content = () => host.querySelector('.compact-test-content') as HTMLElement;

    function pressOption() {
        const option = host.querySelector('[role="option"]') as HTMLElement;
        act(() => {
            option.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            option.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            option.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            option.click();
        });
    }

    it('opens the already selected page from its list and backs out of a nested pane before the list', () => {
        act(() => root.render(<Harness />));
        expect([sidebar().hidden, content().hidden]).toEqual([false, true]);
        pressOption();
        expect([sidebar().hidden, content().hidden]).toEqual([true, false]);
        act(() => buttonNamed('Open detail').click());
        act(() => buttonNamed(m.desktop_settings_copy_back()).click());
        expect([sidebar().hidden, content().hidden]).toEqual([true, false]);
        act(() => buttonNamed(m.desktop_settings_copy_back()).click());
        expect([sidebar().hidden, content().hidden]).toEqual([false, true]);
    });

    it('goes back one level at a time, down to the depth it was opened at', () => {
        act(() => root.render(<Harness />));
        pressOption();
        act(() => buttonNamed('Open detail').click());
        expect(backLayerCount()).toBe(2);
        act(() => void closeTopBackLayer());
        expect([sidebar().hidden, content().hidden]).toEqual([true, false]);
        act(() => void closeTopBackLayer());
        expect([sidebar().hidden, content().hidden, backLayerCount()]).toEqual([false, true, 0]);
    });

    it('opens the page for a host-routed search result', () => {
        act(() => root.render(<Harness search />));
        pressOption();
        expect([sidebar().hidden, content().hidden]).toEqual([true, false]);
    });

    it('uses list navigation below 760px in a wide window and keeps the draft across resizing', () => {
        compact = false;
        const observers = new Map<Element, ResizeObserverCallback>();
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(private callback: ResizeObserverCallback) {}
                observe(element: Element) {
                    observers.set(element, this.callback);
                }
                unobserve(element: Element) {
                    observers.delete(element);
                }
                disconnect() {}
            }
        );
        act(() => root.render(<Harness />));
        const layout = host.firstElementChild!;
        const resize = (width: number) =>
            act(() =>
                observers.get(layout)?.(
                    [{ target: layout, contentRect: { width } } as ResizeObserverEntry],
                    {} as ResizeObserver
                )
            );
        const input = host.querySelector('input[aria-label="Draft"]') as HTMLInputElement;
        input.value = 'Tablet draft';
        resize(759);
        expect([sidebar().hidden, content().hidden]).toEqual([false, true]);
        pressOption();
        expect([sidebar().hidden, content().hidden]).toEqual([true, false]);
        resize(760);
        expect([sidebar().hidden, content().hidden]).toEqual([false, false]);
        resize(759);
        expect([sidebar().hidden, content().hidden]).toEqual([true, false]);
        expect(host.querySelector('input[aria-label="Draft"]')).toBe(input);
        expect(input.value).toBe('Tablet draft');
        vi.unstubAllGlobals();
    });

    it('keeps the mounted draft when switching to desktop and back to the phone list', () => {
        act(() => root.render(<Harness />));
        const input = host.querySelector('input[aria-label="Draft"]') as HTMLInputElement;
        input.value = 'Kept draft';
        act(() => {
            compact = false;
            media.dispatchEvent(new Event('change'));
        });
        expect([sidebar().hidden, content().hidden, input.value]).toEqual([false, false, 'Kept draft']);
        act(() => {
            compact = true;
            media.dispatchEvent(new Event('change'));
        });
        expect([sidebar().hidden, content().hidden, input.value]).toEqual([false, true, 'Kept draft']);
        expect(host.querySelector('input[aria-label="Draft"]')).toBe(input);
    });
});
