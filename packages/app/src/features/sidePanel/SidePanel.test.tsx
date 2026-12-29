// @vitest-environment happy-dom
import { getLocale, setLocale } from '@clowdy/i18n';
import { ArrowDown, ArrowUp, Commit, MergeInto } from '@clowdy/icons/14';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    type FixtureData,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { FloatingSideChats } from '../sideChats/FloatingSideChats';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { terminalsStoreOf } from '../terminal/useTerminalsStore';
import { alwaysShowInfo } from './alwaysShowInfo';
import { panelMemory } from './panelMemoryPreference';
import { railLabels } from './railLabelsPreference';
import { SidePanelLayout } from './SidePanelLayout';
import { SidePanelRail } from './SidePanelRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The editor and the file tree have tests of their own; here the panel only has to show the tab.
// It is told which of its two tabs it draws, and says when it is built: the two tabs are one component, which stays built when the panel moves between them (the view inside it is made again for the file manager of the tab on show).
const built = vi.hoisted(() => vi.fn());

vi.mock('../files/FilesTab', async () => {
    const { useEffect } = await import('react');

    return {
        default: ({ variant }: { variant?: string }) => {
            useEffect(() => {
                built();
            }, []);

            return <p>{variant === 'docs' ? 'The docs' : 'The files'}</p>;
        },
    };
});
// Keep message content while excluding asynchronous syntax highlighting from panel composition checks.
vi.mock('@clowdy/components/CodeHighlighter', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/CodeHighlighter')>()),
    CodeHighlighter: ({ code }: { code: string }) => <pre>{code}</pre>,
}));
// So has the terminal.
vi.mock('../terminal/TerminalTab', () => ({ default: () => <p>The terminal</p> }));
// And the tasks.
vi.mock('../tasks', () => ({ Screen: () => <p>The tasks</p> }));
// And the changes.
vi.mock('../changes/ChangesTab', () => ({ default: () => <p>The changes</p> }));
// The babel plugin that makes the app's components observers does not run under Vitest: the panel is one, to follow the tab that is chosen.
vi.mock('./SidePanel', async importOriginal => ({
    SidePanel: observer((await importOriginal<typeof import('./SidePanel')>()).SidePanel),
}));

// The babel plugin that makes the app's components observers does not run under Vitest.
const Layout = observer(SidePanelLayout);
const Rail = observer(SidePanelRail);
/** The page with its side panel, and the rail at the window's right edge. */
const Frame = () => (
    <>
        <Layout>
            <p>The page</p>
        </Layout>
        <Rail />
    </>
);

const memory = () => {
    const data = new Map<string, string>();

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    };
};

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = (target: HTMLElement) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        target.click();
    });
/** The two clicks of a double click: the browser counts them in `detail`. */
const doubleClick = (target: HTMLElement) =>
    act(async () => {
        for (const detail of [1, 2])
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
    });
const panel = () => container.querySelector<HTMLElement>('aside[aria-label="Panel"]');
const rail = () => container.querySelector<HTMLElement>('nav[aria-label="Panel tabs"]');
/** The item of a tab, found by the label under its glyph: a badge on the glyph is text of the button too. */
const tab = (name: string) =>
    [...(rail()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        button => button.lastElementChild?.textContent === name
    );
const ui = () => store.ui.forProject(store.selectedProjectId!);
const settingsItem = () =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Settings');

/** A window with no project on show: the projects are loaded and there are none. */
async function withoutProjects() {
    const empty = new RootStore(new FixtureTransport({ data: { ...createFixtureData(), projects: [] } }), {
        storage: memory(),
    });

    await empty.load();
    store.dispose();
    store = empty;
}

async function draw(element: React.ReactElement) {
    act(() => root.render(<RootStoreProvider value={store}>{element}</RootStoreProvider>));
    await settle();
}

beforeEach(async () => {
    alwaysShowInfo.setEnabled(false);
    // Local storage of the test window would carry a width and an open panel from one test to the next.
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    await settle();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
});

describe('the corner at the top of the rail', () => {
    it('offers width changes only when both sizes are available', async () => {
        await draw(<Frame />);
        await press(tab('Files')!);
        const sizeButton = () => container.querySelector('[data-side-panel-size]');
        expect(sizeButton()).not.toBeNull();
        await press(tab('Info')!);
        expect(sizeButton()).toBeNull();
        await press(tab('Tasks')!);
        expect(sizeButton()).not.toBeNull();
        act(() => {
            ui().showSidePanelTab('files');
            store.ui.setWindowFitsHalf(false);
        });
        await settle();
        expect(sizeButton()).toBeNull();
    });

    it('expands and restores from the divider without resetting the saved width or rebuilding the tab', async () => {
        localStorage.setItem('clowdy:side-panel-width:files', '720');
        try {
            await draw(<Frame />);
            await press(tab('Files')!);
            const content = panel()!.querySelector('p');
            const edge = container.querySelector<HTMLElement>('[aria-label="Resize the side panel"]')!;
            await act(async () => {
                edge.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            });

            expect(panel()!.hasAttribute('data-expanded')).toBe(true);
            const restore = panel()!.querySelector<HTMLElement>('[aria-label="Restore side panel"]')!;
            expect(restore).not.toBeNull();
            await act(async () => {
                restore.parentElement!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            });

            expect(panel()!.hasAttribute('data-expanded')).toBe(false);
            expect(panel()!.querySelector('p')).toBe(content);
            expect(localStorage.getItem('clowdy:side-panel-width:files')).toBe('720');
        } finally {
            localStorage.removeItem('clowdy:side-panel-width:files');
        }
    });

    it('shows an accessible mascot at the top with and without a project', async () => {
        await draw(<Rail />);
        expect(container.querySelector('[data-expression] button[aria-label="Poke mascot"]')).not.toBeNull();
        await withoutProjects();
        await draw(<Rail />);
        expect(container.querySelector('[data-expression] button[aria-label="Poke mascot"]')).not.toBeNull();
    });

    it('wobbles once when another chat starts a turn, but not for activity already present', async () => {
        act(() =>
            runInAction(() => {
                store.activity.chats.clear();
                store.activity.runs.clear();
                store.activity.chats.set('start-a', {
                    id: 'start-a',
                    projectId: FIXTURE_PROJECT_ID,
                    title: 'A',
                    orchestratorRunId: 'start-run-a',
                });
                store.activity.chats.set('start-b', {
                    id: 'start-b',
                    projectId: FIXTURE_PROJECT_ID,
                    title: 'B',
                    orchestratorRunId: 'start-run-b',
                });
                store.activity.runs.set('start-run-a', {
                    id: 'start-run-a',
                    projectId: FIXTURE_PROJECT_ID,
                    rootRunId: 'start-run-a',
                    chatId: 'start-a',
                    name: 'A',
                    summary: 'A',
                    status: 'running',
                });
                store.activity.runs.set('start-run-b', {
                    id: 'start-run-b',
                    projectId: FIXTURE_PROJECT_ID,
                    rootRunId: 'start-run-b',
                    chatId: 'start-b',
                    name: 'B',
                    summary: 'B',
                    status: 'succeeded',
                });
            })
        );
        const previous = Object.getOwnPropertyDescriptor(SVGElement.prototype, 'animate');
        const animate = vi.fn();
        const media = vi.spyOn(window, 'matchMedia').mockReturnValue({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        } as unknown as MediaQueryList);
        Object.defineProperty(SVGElement.prototype, 'animate', { configurable: true, value: animate });
        try {
            await draw(<Rail />);
            expect(animate).not.toHaveBeenCalled();
            vi.useFakeTimers();
            await act(async () =>
                runInAction(() => {
                    const run = store.activity.runs.get('start-run-b')!;
                    store.activity.runs.set(run.id, { ...run, status: 'queued' });
                })
            );
            expect(animate).toHaveBeenCalledTimes(1);
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('working');
            act(() => window.dispatchEvent(new Event('clowdy:message-sent')));
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('starting');
            await act(async () =>
                runInAction(() => {
                    const run = store.activity.runs.get('start-run-b')!;
                    store.activity.runs.set(run.id, { ...run, status: 'running' });
                })
            );
            expect(animate).toHaveBeenCalledTimes(1);
            await act(async () =>
                runInAction(() => {
                    const run = store.activity.runs.get('start-run-b')!;
                    store.activity.runs.set(run.id, { ...run, status: 'succeeded' });
                })
            );
            await act(async () =>
                runInAction(() => {
                    const run = store.activity.runs.get('start-run-b')!;
                    store.activity.runs.set(run.id, { ...run, status: 'queued' });
                })
            );
            expect(animate).toHaveBeenCalledTimes(2);
            await act(async () => vi.advanceTimersByTime(2999));
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('starting');
            await act(async () => vi.advanceTimersByTime(1));
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('working');
            await act(async () =>
                runInAction(() => {
                    const run = store.activity.runs.get('start-run-b')!;
                    const chat = store.activity.chats.get('start-b')!;
                    store.activity.runs.set(run.id, { ...run, status: 'succeeded' });
                    store.activity.chats.set(chat.id, {
                        ...chat,
                        completion: { id: 'start-b-finished', at: 42, runId: run.id },
                    });
                })
            );
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('happy');
            act(() => window.dispatchEvent(new Event('clowdy:message-sent')));
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('happy');
            await act(async () =>
                runInAction(() => {
                    const run = store.activity.runs.get('start-run-b')!;
                    store.activity.runs.set(run.id, { ...run, status: 'queued' });
                })
            );
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('happy');
            await act(async () => vi.advanceTimersByTime(550));
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('happy');
            await act(async () => vi.advanceTimersByTime(3450));
            expect(container.querySelector<HTMLElement>('[data-expression]')?.dataset.expression).toBe('working');
        } finally {
            vi.useRealTimers();
            media.mockRestore();
            if (previous) Object.defineProperty(SVGElement.prototype, 'animate', previous);
            else Reflect.deleteProperty(SVGElement.prototype, 'animate');
        }
    });

    it('shows sustained host load and clears it when the daemon no longer reports load', async () => {
        const original = await store.transport.getHealth();
        const getHealth = vi.spyOn(store.transport, 'getHealth').mockResolvedValue({ ...original, cpuLoad: 0.95 });
        vi.useFakeTimers();
        try {
            await act(async () => {
                root.render(
                    <RootStoreProvider value={store}>
                        <Rail />
                    </RootStoreProvider>
                );
            });
            const mascot = container.querySelector<HTMLElement>('[data-expression]')!;
            expect(mascot.hasAttribute('data-high-load')).toBe(false);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(10_000);
            });
            expect(mascot.hasAttribute('data-high-load')).toBe(true);
            getHealth.mockResolvedValue(original);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(5000);
            });
            expect(mascot.hasAttribute('data-high-load')).toBe(false);
        } finally {
            vi.useRealTimers();
            getHealth.mockRestore();
        }
    });

    it('leans further toward a more distant pointer on the chrome and returns over content', async () => {
        await draw(<Rail />);
        const rail = container.querySelector('[data-mascot-chrome]')!;
        const mascot = container.querySelector<SVGSVGElement>('[data-expression] svg[viewBox="0 0 100 100"]')!;
        act(() => rail.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 45, clientY: 0 })));
        expect(mascot.style.transform).toBe('rotate(1deg)');
        act(() => rail.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 450, clientY: 0 })));
        expect(mascot.style.transform).toBe('rotate(10deg)');
        act(() =>
            container.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 450, clientY: 0 }))
        );
        expect(mascot.style.transform).toBe('rotate(0deg)');
    });

    it('watches the focused message editor and resumes normal behavior on blur', async () => {
        await draw(<Rail />);
        const mascot = container.querySelector<HTMLElement>('[data-expression]')!;
        const composer = document.createElement('div');
        composer.setAttribute('data-message-composer', 'true');
        const editor = document.createElement('div');
        editor.contentEditable = 'true';
        editor.setAttribute('contenteditable', 'true');
        editor.tabIndex = 0;
        composer.append(editor);
        const other = document.createElement('input');
        container.append(composer, other);
        act(() => {
            window.dispatchEvent(new Event('focus'));
            editor.focus();
        });
        expect(mascot.dataset.expression).toBe('curious');
        vi.useFakeTimers();
        try {
            act(() => window.dispatchEvent(new Event('clowdy:message-sent')));
            expect(mascot.dataset.expression).toBe('starting');
            await act(async () => vi.advanceTimersByTime(3000));
            expect(mascot.dataset.expression).toBe('curious');
        } finally {
            vi.useRealTimers();
        }
        act(() => other.focus());
        expect(mascot.dataset.expression).not.toBe('curious');
        act(() => editor.focus());
        expect(mascot.dataset.expression).toBe('curious');
        act(() => window.dispatchEvent(new Event('blur')));
        expect(mascot.dataset.expression).not.toBe('curious');
    });

    it('reacts to activity across chats, pointer proximity and a completion', async () => {
        act(() => {
            store.activity.chats.clear();
            store.activity.runs.clear();
            store.activity.chats.set('mascot-a', {
                id: 'mascot-a',
                projectId: FIXTURE_PROJECT_ID,
                title: 'A',
                orchestratorRunId: 'mascot-run-a',
            });
            store.activity.chats.set('mascot-b', {
                id: 'mascot-b',
                projectId: FIXTURE_PROJECT_ID,
                title: 'B',
                orchestratorRunId: 'mascot-run-b',
            });
            store.activity.runs.set('mascot-run-a', {
                id: 'mascot-run-a',
                projectId: FIXTURE_PROJECT_ID,
                rootRunId: 'mascot-run-a',
                chatId: 'mascot-a',
                name: 'A',
                summary: 'A',
                status: 'running',
            });
            store.activity.runs.set('mascot-run-b', {
                id: 'mascot-run-b',
                projectId: FIXTURE_PROJECT_ID,
                rootRunId: 'mascot-run-b',
                chatId: 'mascot-b',
                name: 'B',
                summary: 'B',
                status: 'waiting_user',
            });
        });
        await draw(<Rail />);
        const mascot = container.querySelector<HTMLElement>('[data-expression]')!;
        expect(mascot.dataset.expression).toBe('waiting');
        act(() => {
            const waiting = store.activity.runs.get('mascot-run-b')!;
            store.activity.runs.set(waiting.id, { ...waiting, status: 'succeeded' });
            const chat = store.activity.chats.get('mascot-b')!;
            store.activity.chats.set(chat.id, { ...chat, completion: { id: 'finished-b', at: 42, runId: waiting.id } });
        });
        expect(mascot.dataset.expression).toBe('happy');
        act(() =>
            container
                .querySelector('[data-mascot-chrome]')!
                .dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 0, clientY: 0 }))
        );
        expect(mascot.dataset.expression).toBe('happy');
        act(() => window.dispatchEvent(new PointerEvent('pointerout', { relatedTarget: null })));
        expect(mascot.dataset.expression).toBe('happy');
        const titleBand = document.createElement('header');
        titleBand.setAttribute('data-mascot-chrome', '');
        const titleButton = document.createElement('button');
        titleBand.append(titleButton);
        container.append(titleBand);
        act(() => titleButton.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })));
        expect(mascot.dataset.expression).toBe('happy');
        act(() => container.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 0, clientY: 0 })));
        expect(mascot.dataset.expression).toBe('happy');
        act(() => {
            const chat = store.activity.chats.get('mascot-b')!;
            store.activity.chats.set(chat.id, { ...chat, completion: undefined });
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 4050));
        });
        expect(mascot.dataset.expression).toBe('working');
        act(() =>
            container
                .querySelector('[data-mascot-chrome]')!
                .dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 0, clientY: 0 }))
        );
        expect(mascot.dataset.expression).toBe('curious');
        act(() => container.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 0, clientY: 0 })));
        expect(mascot.dataset.expression).toBe('working');
        act(() => store.activity.runs.clear());
        expect(mascot.dataset.expression).toBe('sleeping');
    });
});

describe('the side panel of the window', () => {
    it('does not open the native Browser when the selected place has no daemon binding', async () => {
        const previous = Object.getOwnPropertyDescriptor(window, 'desktop');
        const command = vi.fn(async () => ({ tabs: [], selectedId: null }));
        const binding = vi.spyOn(store, 'panelPlaceBinding').mockReturnValue(undefined);
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { browser: { command, onState: () => () => {}, onFocusAddress: () => () => {} } },
        });
        try {
            act(() => ui().openSidePanelTab('browser'));
            await draw(<Frame />);
            expect(panel()?.querySelector('[data-tab="browser"]')).not.toBeNull();
            expect(panel()?.querySelector('[data-browser-toast-anchor]')).toBeNull();
            expect(command).not.toHaveBeenCalled();
        } finally {
            binding.mockRestore();
            if (previous) Object.defineProperty(window, 'desktop', previous);
            else delete (window as { desktop?: unknown }).desktop;
        }
    });

    it('is not there until the person opens it, and the page it sits beside is', async () => {
        await draw(
            <Layout>
                <p>The page</p>
            </Layout>
        );

        expect(container.textContent).toBe('The page');
        expect(panel()).toBeNull();
        expect(container.querySelector('[role="separator"]')).toBeNull();
    });

    it('opens beside the page with the edge to drag it by, and shuts again, with the page kept the whole time', async () => {
        const mounted = vi.fn();
        const unmounted = vi.fn();

        function Page() {
            useEffect(() => {
                mounted();

                return unmounted;
            }, []);

            return <p>The page</p>;
        }

        await draw(
            <Layout>
                <Page />
            </Layout>
        );

        act(() => ui().toggleSidePanel());
        await settle();

        expect(panel()).not.toBeNull();
        expect(container.querySelector('[role="separator"][aria-label="Resize the side panel"]')).not.toBeNull();
        expect(container.textContent).toContain('The page');

        act(() => ui().toggleSidePanel());
        await settle();

        expect(panel()).toBeNull();
        expect(container.textContent).toContain('The page');
        // The page was built once: opening and shutting the panel did not build it again, so a draft in it would have stayed.
        expect(mounted).toHaveBeenCalledOnce();
        expect(unmounted).not.toHaveBeenCalled();
    });

    it('stays where it is while Settings is open over it, which is a window and not a screen in its place', async () => {
        act(() => ui().toggleSidePanel());
        store.ui.openSettings();
        await draw(
            <Layout>
                <p>The page</p>
            </Layout>
        );

        expect(panel()).not.toBeNull();

        act(() => store.ui.closeSettings());
        await settle();

        expect(panel()).not.toBeNull();
    });

    it('is drawn only while the window shows a project', async () => {
        await withoutProjects();
        await draw(
            <Layout>
                <p>The page</p>
            </Layout>
        );

        expect(store.selectedProjectId).toBeNull();
        expect(panel()).toBeNull();
    });

    it('removes the panel immediately on close', async () => {
        act(() => ui().toggleSidePanel());
        await draw(
            <Layout>
                <p>The page</p>
            </Layout>
        );
        expect(panel()).not.toBeNull();

        act(() => ui().toggleSidePanel());
        expect(panel()).toBeNull();
        expect(container.textContent).toContain('The page');
    });

    it('is open for the project it was opened in, and not for another', async () => {
        await draw(
            <Layout>
                <p>The page</p>
            </Layout>
        );

        act(() => ui().toggleSidePanel());
        await settle();

        expect(panel()).not.toBeNull();

        act(() =>
            store.selectProject(
                store.projects.find(project => project.id !== store.selectedProjectId && !project.personal)!.id
            )
        );
        await settle();

        expect(panel()).toBeNull();
    });

    it('opens on Files by default and can switch to another tab', async () => {
        act(() => ui().toggleSidePanel());
        await draw(<Frame />);
        await settle();
        expect(tab('Files')?.getAttribute('aria-current')).toBe('page');
        expect(panel()?.querySelector('[aria-label="Files"][class*="plate"]')?.textContent).toBe('The files');
        await press(tab('Changes')!);
        await settle();
        expect(ui().sidePanelTab).toBe('changes');
        expect(panel()?.textContent).toBe('The changes');
    });

    it('has a Docs tab, which is the Files view for the documents: the panel keeps the one component built when it moves between the two', async () => {
        built.mockClear();
        act(() => ui().toggleSidePanel());
        await draw(<Frame />);

        await settle();

        expect(panel()?.querySelector('[aria-label="Files"][class*="plate"]')?.textContent).toBe('The files');

        await press(tab('Docs')!);
        await settle();

        expect(ui().sidePanelTab).toBe('docs');
        expect(panel()?.querySelector('[aria-label="Docs"][class*="plate"]')?.textContent).toBe('The docs');
        expect(tab('Docs')?.getAttribute('aria-current')).toBe('page');

        await press(tab('Files')!);
        await settle();

        expect(panel()?.textContent).toContain('The files');
        expect(built).toHaveBeenCalledOnce();
    });

    it('has a Terminal tab after Docs, which shows the terminal', async () => {
        await draw(<Frame />);

        act(() => ui().toggleSidePanel());
        await settle();

        const names = [...(rail()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].map(
            button => button.textContent
        );

        expect(names).toEqual(['Info', 'Files', 'Changes', 'Docs', 'Terminal', 'Tasks', 'Browser']);

        await press(tab('Terminal')!);
        await settle();

        expect(ui().sidePanelTab).toBe('terminal');
        expect(tab('Terminal')?.getAttribute('aria-current')).toBe('page');
        expect(panel()?.querySelector('[aria-label="Terminal"][class*="plate"]')?.textContent).toBe('The terminal');
        expect(panel()?.textContent).not.toContain('The files');
    });

    it('has a Changes tab after Files, which shows the changes beside the chat', async () => {
        await draw(<Frame />);

        await press(tab('Changes')!);
        await settle();

        expect(ui().sidePanelTab).toBe('changes');
        expect(tab('Changes')?.getAttribute('aria-current')).toBe('page');
        expect(panel()?.querySelector('[aria-label="Changes"][class*="plate"]')?.textContent).toBe('The changes');
        // It is a list beside a view: the window fits it beside the chat, and the panel's least width is the one such a view needs.
        expect(panel()?.hasAttribute('data-expanded')).toBe(false);
        expect(ui().sidePanelNoHalf).toBeNull();

        await press(tab('Changes')!);
        await settle();

        expect(ui().sidePanelOpen).toBe(false);
    });

    it('opens Tasks beside the chat by default and allows expanding it wide', async () => {
        await draw(<Frame />);

        await press(tab('Tasks')!);
        await settle();

        expect(ui().sidePanelTab).toBe('tasks');
        expect(tab('Tasks')?.getAttribute('aria-current')).toBe('page');
        expect(panel()?.querySelector('[aria-label="Tasks"][class*="plate"]')?.textContent).toBe('The tasks');
        expect(panel()?.hasAttribute('data-expanded')).toBe(false);
        expect(ui().sidePanelExpanded).toBe(false);
        act(() => ui().setSidePanelSize('wide'));
        await draw(<Frame />);
        expect(panel()?.hasAttribute('data-expanded')).toBe(true);

        await press(tab('Files')!);
        await settle();

        expect(panel()?.hasAttribute('data-expanded')).toBe(false);
    });

    it('keeps the chosen tab for the project, and starts another project on Files', async () => {
        act(() => ui().toggleSidePanel());
        act(() => ui().showSidePanelTab('files'));
        await draw(<Frame />);
        await settle();

        expect(panel()?.textContent).toContain('The files');

        const other = store.projects.find(project => project.id !== store.selectedProjectId && !project.personal)!.id;

        act(() => store.selectProject(other));
        act(() => ui().toggleSidePanel());
        await settle();

        expect(tab('Files')?.getAttribute('aria-current')).toBe('page');
    });
});

describe('the rail of the side panel', () => {
    it('keeps the tool names in English in the Russian interface', async () => {
        const previous = getLocale();
        try {
            act(() => setLocale('ru'));
            await draw(<Frame />);
            const buttons = [...rail()!.querySelectorAll('button')];
            expect(buttons.map(button => button.lastElementChild?.textContent)).toEqual([
                'Info',
                'Files',
                'Changes',
                'Docs',
                'Terminal',
                'Tasks',
                'Browser',
            ]);
            expect(container.querySelector('#side-chats-toggle')?.textContent).toBe('Ask');
            expect(settingsItem()).toBeDefined();
        } finally {
            act(() => setLocale(previous));
        }
    });

    it('restores the previous tool when Ask are undocked and the panel reopens', async () => {
        const sideChats = sideChatsOf(store.selectedProjectId!);
        act(() => {
            sideChats.rememberPanelTab('terminal');
            sideChats.setDocked(true);
            ui().openSidePanelTab('sideChats');
        });
        await draw(<Frame />);
        await press(container.querySelector<HTMLElement>('[aria-label="Undock Ask"]')!);

        expect(sideChats.docked).toBe(false);
        expect(ui().sidePanelOpen).toBe(false);
        expect(ui().sidePanelTab).toBe('terminal');
        act(() => ui().toggleSidePanel());
        await settle();
        expect(panel()?.textContent).toContain('The terminal');
    });

    it('is there whether the panel is open or not, with an item for each tab, and none is current while the panel is shut', async () => {
        await draw(<Frame />);

        expect(panel()).toBeNull();
        expect([...rail()!.querySelectorAll('button')].map(button => button.textContent)).toEqual([
            'Info',
            'Files',
            'Changes',
            'Docs',
            'Terminal',
            'Tasks',
            'Browser',
        ]);
        expect(rail()!.querySelector('[aria-current]')).toBeNull();

        act(() => ui().toggleSidePanel());
        await settle();

        expect(rail()!.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
        expect(tab('Files')?.getAttribute('aria-current')).toBe('page');
    });

    it('opens a shut panel on the tab that is clicked, changes the tab of an open one, and shuts it when the tab that is shown is clicked', async () => {
        await draw(<Frame />);

        await press(tab('Files')!);
        await settle();

        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('files');

        await press(tab('Terminal')!);
        await settle();

        expect(ui().sidePanelOpen).toBe(true);
        expect(ui().sidePanelTab).toBe('terminal');

        await press(tab('Terminal')!);
        await settle();

        expect(ui().sidePanelOpen).toBe(false);
        expect(panel()).toBeNull();
        expect(rail()!.querySelector('[aria-current]')).toBeNull();

        await press(tab('Terminal')!);
        await settle();

        expect(ui().sidePanelOpen).toBe(true);
    });

    it('toggles on every click, however fast they come after one another at one place, so a double click is two toggles', async () => {
        await draw(<Frame />);

        // The browser counts such clicks in `detail`, and every one of them counts.
        for (const detail of [1, 2, 3]) {
            await act(
                async () =>
                    void tab('Files')!.dispatchEvent(
                        new MouseEvent('click', { bubbles: true, cancelable: true, detail })
                    )
            );
        }

        // Opened, shut, opened.
        expect(ui().sidePanelOpen).toBe(true);

        await doubleClick(tab('Files')!);

        expect(ui().sidePanelOpen).toBe(true);
    });

    it('has the mascot before the panel tabs and Settings at the bottom', async () => {
        await draw(<Frame />);

        const items = [...container.querySelectorAll<HTMLButtonElement>('button')];

        expect(items.map(button => button.textContent || button.getAttribute('aria-label'))).toEqual([
            'Poke mascot',
            'Info',
            'Files',
            'Changes',
            'Docs',
            'Terminal',
            'Tasks',
            'Browser',
            'Ask',
            'Settings',
        ]);
        expect(items.find(button => button.textContent === 'Ask')!.className).toMatch(/bottom/);
        expect(tab('Files')!.className).not.toMatch(/bottom/);
    });

    it('opens the Settings window with its item, which is current while it is open and does not touch the panel', async () => {
        await draw(<Frame />);

        expect(settingsItem()!.getAttribute('aria-current')).toBeNull();

        await press(settingsItem()!);

        expect(store.ui.settingsOpen).toBe(true);
        expect(settingsItem()!.getAttribute('aria-current')).toBe('page');
        expect(ui().sidePanelOpen).toBe(false);
        // The rail stays whole under the window.
        expect(rail()).not.toBeNull();

        act(() => store.ui.closeSettings());
        await settle();

        expect(settingsItem()!.getAttribute('aria-current')).toBeNull();
    });

    it('shows the mascot and Settings without a project, but no panel tabs', async () => {
        await withoutProjects();
        await draw(<Frame />);

        expect(rail()).toBeNull();
        expect(settingsItem()).toBeDefined();
        expect(
            [...container.querySelectorAll('button')].map(
                button => button.textContent || button.getAttribute('aria-label')
            )
        ).toEqual(['Poke mascot', 'Settings']);
        expect(settingsItem()!.className).toMatch(/bottom/);
    });
});

describe('the Changes item of the rail', () => {
    /** The markup of an icon as the rail draws it, to tell which icon an item has. */
    const markupOf = (Icon: typeof Commit) => {
        const host = document.createElement('div');
        const iconRoot = createRoot(host);

        act(() => iconRoot.render(<Icon width={14} height={14} aria-hidden />));
        const markup = host.querySelector('svg')!.innerHTML;

        act(() => iconRoot.unmount());

        return markup;
    };
    const iconOf = () => tab('Changes')!.querySelector('svg')!.innerHTML;
    const dot = () => tab('Changes')!.querySelector('[class*="dot"]');
    const nameOf = () => tab('Changes')!.getAttribute('aria-label');
    /** What the tooltip of the Changes tab says once the keyboard has brought focus to it. */
    async function tooltipText() {
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
            tab('Changes')!.focus();
        });
        await settle();

        return document.querySelector('[role="tooltip"]')?.textContent ?? '';
    }

    /**
     * A window with the chat that works in a worktree open: three uncommitted files (none with `clean`), two commits that the base does not have, and the pull request the script says.
     * `remote` is where the branch stands against its upstream.
     */
    async function inWorktree(
        script: 'open' | 'none' | 'draft' | 'merged',
        {
            clean,
            remote,
            tweak,
        }: { clean?: true; remote?: 'ahead' | 'behind'; tweak?: (data: FixtureData) => void } = {}
    ) {
        const data = withFixtureWorkspace(createFixtureData());

        data.pullRequests['/Users/dev/car-rental'] = { checkout: 'none', worktree: script };
        tweak?.(data);
        store.dispose();
        store = new RootStore(
            new FixtureTransport({ data, gitWrites: { ...(clean && { clean }), ...(remote && { remote }) } }),
            {
                storage: memory(),
            }
        );
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        ui().openChat(FIXTURE_WORKSPACE_CHAT_ID);
        await draw(<Frame />);
        await settle();
    }

    /** A merged pull request that only the history knows (the script says none), which Source Control lists unless the branch has moved past it. */
    const history = (movedPast?: true) => (data: FixtureData) => {
        data.branchPullRequests = {
            '/Users/dev/car-rental': {
                'clowdy/ab12cd34': [
                    {
                        number: 9,
                        state: 'merged',
                        head: 'clowdy/ab12cd34',
                        base: 'main',
                        title: 'Earlier work',
                        url: 'https://github.com/acme/car-rental/pull/9',
                        updatedAt: 9,
                        ...(movedPast && { movedPast }),
                    },
                ],
            },
        };
    };

    it('is the commit icon with no dot while the place has nothing to land and nothing uncommitted', async () => {
        await draw(<Frame />);
        await settle();

        expect(iconOf()).toBe(markupOf(Commit));
        expect(dot()).toBeNull();
        expect(nameOf()).toBeNull();
    });

    it('draws the merge icon while the branch has a pull request to show, as Source Control lists it: open, a draft, or a merged one', async () => {
        for (const script of ['open', 'draft', 'merged'] as const) {
            await inWorktree(script);

            expect(iconOf()).toBe(markupOf(MergeInto));
        }
    });

    it('draws the commit icon in every other case: no pull request whether commits wait or not, and a merged one the branch has moved past', async () => {
        await inWorktree('none');

        expect(iconOf()).toBe(markupOf(Commit));

        // Only the history knows the pull request here, which Source Control lists as long as the branch has not moved past it.
        await inWorktree('none', { tweak: history() });

        expect(iconOf()).toBe(markupOf(MergeInto));

        await inWorktree('none', { tweak: history(true) });

        expect(iconOf()).toBe(markupOf(Commit));
    });

    it('draws a dot for files that are uncommitted, whatever the pull request says', async () => {
        for (const script of ['open', 'draft', 'merged'] as const) {
            await inWorktree(script);

            expect(dot()?.getAttribute('data-tone')).toBe('primary');
            expect(nameOf()).toBe('Changes, 3 uncommitted files');
        }

        // Uncommitted files take priority over unmerged commits.
        await inWorktree('none');

        expect(dot()).not.toBeNull();
        expect(nameOf()).toBe('Changes, 3 uncommitted files');
        expect(dot()?.getAttribute('data-tone')).toBe('primary');
    });

    it('draws a dot for commits that are not merged while no pull request holds them', async () => {
        await inWorktree('none', { clean: true });

        expect(dot()).not.toBeNull();
        expect(nameOf()).toMatch(/^Changes, 2 commits not in /);
        expect(dot()?.getAttribute('data-tone')).toBe('neutral');

        // A merged pull request that the branch has moved past holds nothing of what is on it now.
        await inWorktree('none', { clean: true, tweak: history(true) });

        expect(dot()).not.toBeNull();
    });

    it('shows a green dot for an open or draft pull request with no uncommitted files', async () => {
        for (const script of ['open', 'draft'] as const) {
            await inWorktree(script, { clean: true });

            expect(dot()?.getAttribute('data-tone')).toBe('success');
            expect(nameOf()).toMatch(/Changes, (Open|Draft) PR #/);
        }
    });

    it('uses a neutral dot for sync work without an open pull request', async () => {
        await inWorktree('none', { clean: true, remote: 'behind' });
        expect(dot()?.getAttribute('data-tone')).toBe('neutral');

        await inWorktree('merged', { clean: true, remote: 'behind' });

        expect(dot()?.getAttribute('data-tone')).toBe('neutral');
    });

    it('keeps the dot visible while the Changes tab is open or closed', async () => {
        await inWorktree('draft');

        expect(dot()).not.toBeNull();

        await press(tab('Changes')!);
        await settle();

        expect(tab('Changes')?.getAttribute('aria-current')).toBe('page');
        expect(dot()?.getAttribute('data-tone')).toBe('primary');
        expect(nameOf()).toBe('Changes, 3 uncommitted files');
        expect(iconOf()).toBe(markupOf(MergeInto));

        await press(tab('Files')!);
        await settle();

        expect(dot()).not.toBeNull();

        await press(tab('Changes')!);
        await settle();
        await press(tab('Changes')!);
        await settle();

        expect(ui().sidePanelOpen).toBe(false);
        expect(dot()).not.toBeNull();
    });

    it('says in its tooltip what is behind the icon and the dot, under its label', async () => {
        await inWorktree('draft', { remote: 'ahead' });

        const tip = await tooltipText();

        expect(tip.startsWith('Changes')).toBe(true);
        // The branch has commits to push too, but updating it from its base comes first.
        expect(tip).toMatch(/Draft PR #\d+, checks are running1 commit to merge from main3 uncommitted files$/);
    });

    it('says the pull request that merged, and the commits to merge from the base, in its tooltip', async () => {
        await inWorktree('merged', { clean: true, remote: 'behind' });

        const tip = await tooltipText();

        expect(tip).toMatch(/PR #\d+ is merged2 commits to pull$/);
    });

    it('has no dot on the other tabs', async () => {
        await inWorktree('draft');

        expect([...rail()!.querySelectorAll('[class*="dot"]')]).toHaveLength(1);
    });
});

describe('the Terminal item of the rail', () => {
    const terminalDot = () => tab('Terminal')!.querySelector('[class*="dot"]');

    it('shows a green dot only when a command runs in the active place and clears when idle', async () => {
        await draw(<Frame />);
        const terminals = terminalsStoreOf(store.transport);
        const folderId = store.selectedProject!.project.folders[0]!.id;

        expect(terminalDot()).toBeNull();

        await act(async () => {
            await terminals.start(FIXTURE_PROJECT_ID, folderId);
        });
        expect(terminalDot()).toBeNull();

        act(() => terminals.sessions[0]!.update({ busy: true }));
        expect(terminalDot()?.getAttribute('data-tone')).toBe('success');
        expect(tab('Terminal')!.getAttribute('aria-label')).toBe('Terminal, Running command');

        act(() => terminals.sessions[0]!.update({ busy: false }));
        expect(terminalDot()).toBeNull();
    });

    it('follows sidePanelPlace when Terminal was opened for another folder or worktree than the open chat', async () => {
        const data = withFixtureWorkspace(createFixtureData());
        const transport = new FixtureTransport({ data });
        store.dispose();
        store = new RootStore(transport);
        await store.load();
        await draw(<Frame />);

        const terminals = terminalsStoreOf(store.transport);
        const workspace = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;

        await act(async () => {
            const session = await terminals.start(FIXTURE_PROJECT_ID, workspace.folderId, undefined, workspace.id);
            session?.update({ busy: true });
        });
        // Active chat is in the main folder, so the worktree command is not shown until sidePanelPlace points at it.
        expect(terminalDot()).toBeNull();

        act(() => {
            store.ui
                .forProject(FIXTURE_PROJECT_ID)
                .setSidePanelPlace({ folder: store.selectedProject!.project.folders[0]!, workspace });
        });
        expect(terminalDot()?.getAttribute('data-tone')).toBe('success');
    });
});

it('closes and reopens floating Ask with the actual rail button', async () => {
    const side = sideChatsOf(store.selectedProjectId!);
    act(() => {
        side.setDocked(false);
        side.add('c-1');
    });
    await draw(
        <>
            <Frame />
            <FloatingSideChats />
        </>
    );
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        item => item.textContent === 'Ask'
    )!;
    expect(side.visible).toBe(true);
    await press(button);
    expect(side.visible).toBe(false);
    await press(button);
    expect(side.visible).toBe(true);
});

describe('the labels of the rail', () => {
    afterEach(() => railLabels.setShown(true));

    it('are under the icons by default', async () => {
        await draw(<Frame />);

        expect(tab('Files')!.textContent).toBe('Files');
        expect(settingsItem()).not.toBeUndefined();
        expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Ask')).toBe(true);
    });

    it('are dropped from every item of the rail when the preference is off, and each keeps its name for screen readers and its tooltip', async () => {
        railLabels.setShown(false);
        await draw(<Frame />);

        // Every item of the rail but the mascot in its corner: the tabs, Ask and Settings.
        const items = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
            button => button.getAttribute('aria-label') !== 'Poke mascot'
        );

        expect(items.map(button => button.getAttribute('aria-label'))).toEqual([
            'Info',
            'Files',
            'Changes',
            'Docs',
            'Terminal',
            'Tasks',
            'Browser',
            'Ask',
            'Settings',
        ]);
        expect(items.map(button => button.textContent)).toEqual(items.map(() => ''));
        expect(items.flatMap(button => [...button.querySelectorAll('[class*="label"]')])).toEqual([]);
    });

    it('come back when the preference is turned on again', async () => {
        railLabels.setShown(false);
        await draw(<Frame />);
        act(() => railLabels.setShown(true));

        expect(tab('Files')!.textContent).toBe('Files');
    });
});

describe('remember right panel tab modes', () => {
    afterEach(() => panelMemory.setMode('place'));

    async function withWorktree(chatId: string) {
        store.dispose();
        store = new RootStore(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }), {
            storage: memory(),
        });
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        ui().openChat(chatId);
        await draw(<Frame />);
        await settle();
    }

    it('defaults to by folder/worktree and keeps separate tabs per checkout and worktree', async () => {
        expect(panelMemory.mode).toBe('place');
        await withWorktree('c-1');

        await press(tab('Terminal')!);
        await settle();
        expect(panel()?.textContent).toContain('The terminal');

        await act(async () => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await settle();
        expect(panel()).toBeNull();

        await press(tab('Changes')!);
        await settle();
        expect(panel()?.textContent).toContain('The changes');

        // Another chat in the main checkout shares the main checkout's Terminal tab.
        await act(async () => ui().openChat('c-2'));
        await settle();
        expect(panel()?.textContent).toContain('The terminal');

        await act(async () => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await settle();
        expect(panel()?.textContent).toContain('The changes');
    });

    it('keeps the same right panel tab across spaces in stable-across-spaces mode', async () => {
        panelMemory.setMode('global');
        await draw(<Frame />);

        await press(tab('Terminal')!);
        await settle();
        expect(panel()?.textContent).toContain('The terminal');

        const other = store.projects.find(project => project.id !== store.selectedProjectId && !project.personal)!.id;
        await act(async () => store.selectProject(other));
        await settle();

        expect(panel()?.textContent).toContain('The terminal');
    });

    it('keeps the same right panel tab across worktrees of one space in by-space mode', async () => {
        panelMemory.setMode('space');
        await withWorktree('c-1');

        await press(tab('Terminal')!);
        await settle();
        expect(panel()?.textContent).toContain('The terminal');

        await act(async () => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await settle();
        expect(panel()?.textContent).toContain('The terminal');
    });

    it('keeps separate right panel tabs per chat in by-chat mode', async () => {
        panelMemory.setMode('chat');
        await draw(<Frame />);

        await act(async () => ui().openChat('c-1'));
        await press(tab('Terminal')!);
        await settle();
        expect(panel()?.textContent).toContain('The terminal');

        await act(async () => ui().openChat('c-2'));
        await settle();
        expect(panel()).toBeNull();

        await press(tab('Docs')!);
        await settle();
        expect(panel()?.textContent).toContain('The docs');

        await act(async () => ui().openChat('c-1'));
        await settle();
        expect(panel()?.textContent).toContain('The terminal');
    });
});
