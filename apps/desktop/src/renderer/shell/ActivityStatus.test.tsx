// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivityStatus } from './ActivityStatus';

import type { ActivityEntry } from '../stores/ActivityStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
    store: {
        projects: [
            { id: 'one', name: 'Clowdy' },
            { id: 'two', name: 'Reforma' },
        ],
        activity: {
            status: 'ready',
            total: 3,
            unreadTotal: 0,
            spaces: [
                {
                    projectId: 'one',
                    working: true,
                    unread: true,
                    finishedAt: 10,
                    entries: [
                        { id: 'a', chatId: 'chat-one', title: 'Spaces', kind: 'chat', engine: 'codex' },
                        { id: 'b', chatId: 'chat-one', runId: 'run-two', title: 'Research', kind: 'subagent' },
                    ],
                },
                {
                    projectId: 'two',
                    working: true,
                    unread: false,
                    entries: [{ id: 'c', chatId: 'chat-two', title: 'Layout', kind: 'chat' }],
                },
            ],
            open: vi.fn(),
            markSeen: vi.fn(),
        },
    },
}));

vi.mock('../stores', () => ({ useRootStore: () => state.store }));
vi.mock('../shared/ProjectIcon', () => ({ ProjectIcon: () => null }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    state.store.activity.status = 'ready';
    state.store.activity.total = 3;
    state.store.activity.unreadTotal = 0;
    state.store.activity.markSeen.mockClear();
    state.store.activity.open.mockClear();
});

afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = '';
});

describe('agent activity in the title band', () => {
    it('hides when no agents are active and appears again when work starts', async () => {
        state.store.activity.total = 0;
        await act(async () => root.render(<ActivityStatus />));
        expect(container.querySelector('button')).toBeNull();

        state.store.activity.total = 1;
        await act(async () => root.render(<ActivityStatus />));
        expect(container.querySelector('button[aria-label="Agent activity: 1 agent"]')).not.toBeNull();
    });

    it('groups active chats and subagents by Space and opens the selected agent', async () => {
        await act(async () => root.render(<ActivityStatus />));
        const badge = container.querySelector<HTMLButtonElement>('button[aria-label="Agent activity: 3 agents"]')!;
        expect([badge.dataset.tone, badge.dataset.shape]).toEqual(['success', 'pill']);
        expect(badge.querySelector('[data-live]')).not.toBeNull();

        await act(async () => badge.click());

        const sections = [...document.body.querySelectorAll<HTMLElement>('section')];
        expect(sections.map(section => section.getAttribute('aria-label'))).toEqual(['Clowdy', 'Reforma']);
        expect(sections[0].textContent).toContain('Spaces');
        expect(sections[0].textContent).toContain('Research');
        expect(sections[1].textContent).toContain('Layout');
        expect(sections[0].querySelector('[data-provider="codex"]')).not.toBeNull();

        const research = [...sections[0].querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Research')
        )!;
        const layout = [...sections[1].querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Layout')
        )!;
        expect(research.querySelector('svg')).not.toBeNull();
        expect(layout.querySelector('svg')).not.toBeNull();
        await act(async () => research.click());
        expect(state.store.activity.open).toHaveBeenCalledWith('one', 'chat-one', 'run-two');
    });

    it('keeps the menu open when an unread completion is dismissed without navigation', async () => {
        state.store.activity.total = 0;
        state.store.activity.unreadTotal = 1;
        const entries = state.store.activity.spaces[0].entries as ActivityEntry[];
        entries.push({
            id: 'done',
            chatId: 'chat-done',
            title: 'Finished',
            kind: 'chat',
            engine: 'codex',
            unread: true,
            finishedAt: 10,
        });
        await act(async () => root.render(<ActivityStatus />));
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        const action = document.querySelector<HTMLButtonElement>('button[aria-label="Mark Finished completion seen"]')!;
        await act(async () => {
            action.click();
            await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(state.store.activity.markSeen).toHaveBeenCalledWith('one', 'done', 10);
        expect(state.store.activity.open).not.toHaveBeenCalled();
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        entries.pop();
    });

    it('does not say Idle while activity is unavailable', async () => {
        state.store.activity.status = 'unavailable';
        state.store.activity.total = 0;
        await act(async () => root.render(<ActivityStatus />));

        expect(container.querySelector('button[aria-label="Agent activity: Activity unavailable"]')).not.toBeNull();
        expect(container.textContent).not.toContain('Idle');
    });

    it('opens the activity list from the keyboard', async () => {
        await act(async () => root.render(<ActivityStatus />));
        const badge = container.querySelector<HTMLButtonElement>('button[aria-label="Agent activity: 3 agents"]')!;

        await act(async () => {
            badge.focus();
            badge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            badge.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });

        expect(document.body.querySelector('section[aria-label="Clowdy"]')).not.toBeNull();
        const first = document.querySelector<HTMLElement>('section[aria-label="Clowdy"] [role="menuitem"]')!;
        await act(async () => {
            first.focus();
            first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            first.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));
        });
        expect(document.activeElement?.textContent).toContain('Research');
    });
});
