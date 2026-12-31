// @vitest-environment happy-dom

import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTheme } from '../../theme';
import { spaceSwitcher } from '../agents/spaceSwitcherPreference';
import { diagramStylePreference } from '../chats/diagramStylePreference';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { panelMemory } from '../sidePanel/panelMemoryPreference';
import { railLabels } from '../sidePanel/railLabelsPreference';
import { AppearancePage } from './AppearancePage';

const theme = vi.hoisted(() => ({ current: 'system', set: vi.fn() }));

vi.mock('../../theme', async () => {
    const actual = await vi.importActual<typeof import('../../theme')>('../../theme');

    return {
        ...actual,
        getTheme: () => theme.current,
        setTheme: (next: string) => {
            theme.current = next;
            theme.set(next);
        },
    };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const Settings = observer(AppearancePage);

const card = (label: string) => container.querySelector<HTMLElement>(`[role="button"][aria-label="${label}"]`)!;

beforeEach(() => {
    localStorage.removeItem('clowdy:mascot-appearance');
    localStorage.removeItem('clowdy:side-panel-memory');
    localStorage.removeItem('clowdy:color-scheme');
    localStorage.removeItem('clowdy:custom-themes');
    initTheme();
    panelMemory.setMode('place');
    theme.current = 'system';
    theme.set.mockClear();
    railLabels.setShown(true);
    spaceSwitcher.setMode('selector');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<Settings />));
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    railLabels.setShown(true);
    spaceSwitcher.setMode('selector');
    panelMemory.setMode('place');
    localStorage.removeItem('clowdy:side-panel-memory');
    localStorage.removeItem('clowdy:chat-diagram-style');
    diagramStylePreference.reload();
});

describe('AppearancePage', () => {
    it('persists the chat diagram style and falls back to classic for unknown values', () => {
        const choice = (label: string) =>
            [...container.querySelectorAll('button')].find(button => button.textContent === label)!;

        expect(choice('Classic').getAttribute('aria-checked')).toBe('true');
        act(() => choice('Hand-drawn').click());
        expect(localStorage.getItem('clowdy:chat-diagram-style')).toBe('"handDrawn"');
        expect(choice('Hand-drawn').getAttribute('aria-checked')).toBe('true');

        act(() => {
            localStorage.setItem('clowdy:chat-diagram-style', '"unknown"');
            diagramStylePreference.reload();
        });
        expect(choice('Classic').getAttribute('aria-checked')).toBe('true');
    });

    it('places the always-show-info switch in the side panel section and saves changes', () => {
        const heading = [...container.querySelectorAll('h2')].find(element => element.textContent === 'Side panel')!;
        const section = heading.closest('section')!;
        const toggle = section.querySelector<HTMLInputElement>('[role="switch"]')!;
        expect(toggle).not.toBeNull();
        expect(toggle.checked).toBe(true);
        act(() => toggle.click());
        expect(alwaysShowInfo.enabled).toBe(false);
        expect(localStorage.getItem('clowdy:always-show-chat-info')).toBe('false');
        alwaysShowInfo.setEnabled(true);
    });

    it('lets you choose where the right panel tab is remembered and persists the choice', async () => {
        const button = () =>
            container.querySelector<HTMLButtonElement>('button[aria-label="Remember right panel tab"]')!;
        expect(button().textContent).toBe('By folder/worktree');

        await act(async () => button().click());
        const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
        expect(options.map(option => option.textContent)).toEqual([
            'Stable across spaces',
            'By space',
            'By folder/worktree',
            'By chat',
        ]);

        const stable = options.find(option => option.textContent === 'Stable across spaces')!;
        await act(async () => stable.click());
        expect(panelMemory.mode).toBe('global');
        expect(localStorage.getItem('clowdy:side-panel-memory')).toBe('"global"');

        act(() => root.unmount());
        root = createRoot(container);
        act(() => root.render(<Settings />));
        expect(button().textContent).toBe('Stable across spaces');
    });

    it('switches and remembers the space switcher layout', () => {
        const group = container.querySelector('[role="group"][aria-label="Space switcher"]')!;
        expect([...group.querySelectorAll('[role="button"]')].map(button => button.getAttribute('aria-label'))).toEqual(
            ['Top tabs', 'Side rail', 'Paginator']
        );
        expect(card('Paginator').getAttribute('aria-pressed')).toBe('true');
        act(() => card('Top tabs').click());
        expect([
            spaceSwitcher.mode,
            card('Top tabs').getAttribute('aria-pressed'),
            localStorage.getItem('clowdy:space-switcher-mode'),
        ]).toEqual(['tabs', 'true', '"tabs"']);
        act(() => card('Side rail').click());
        expect([spaceSwitcher.mode, card('Side rail').getAttribute('aria-pressed')]).toEqual(['rail', 'true']);
    });
    it('defaults to the tilted square in the bright primary color and maps the removed cloud to flower', () => {
        const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        expect(button('Tilted square').getAttribute('aria-pressed')).toBe('true');
        expect(button('Bright primary').getAttribute('aria-pressed')).toBe('true');
        act(() => {
            localStorage.setItem('clowdy:mascot-appearance', JSON.stringify({ shape: 'Cloud', color: 'Pink' }));
            window.dispatchEvent(new Event('storage'));
        });
        expect(button('Flower').getAttribute('aria-pressed')).toBe('true');
        expect(button('Pink').getAttribute('aria-pressed')).toBe('true');
    });

    it('offers the five requested shapes', () => {
        const group = container.querySelector('[role="group"][aria-label="Mascot shape"]')!;
        expect([...group.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual([
            'Triangle',
            'Circle',
            'Tilted square',
            'Star',
            'Flower',
        ]);
    });

    it.each(['Square', 'Diamond'])('maps the saved %s to the tilted square and retains its color', shape => {
        act(() => {
            localStorage.setItem('clowdy:mascot-appearance', JSON.stringify({ shape, color: 'Blue' }));
            window.dispatchEvent(new Event('storage'));
        });
        expect(container.querySelector('button[aria-label="Tilted square"]')?.getAttribute('aria-pressed')).toBe(
            'true'
        );
        expect(container.querySelector('button[aria-label="Blue"]')?.getAttribute('aria-pressed')).toBe('true');
    });

    it('persists mascot choices and restores them when reopened', () => {
        const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        act(() => {
            button('Star').click();
            button('Pink').click();
        });
        expect(button('Star').getAttribute('aria-pressed')).toBe('true');
        expect(button('Pink').getAttribute('aria-pressed')).toBe('true');
        act(() => root.unmount());
        root = createRoot(container);
        act(() => root.render(<Settings />));
        expect(button('Star').getAttribute('aria-pressed')).toBe('true');
        expect(button('Pink').getAttribute('aria-pressed')).toBe('true');
    });

    it.each([
        ['Orange', 'Bright primary'],
        ['Yellow', 'Bright primary'],
        ['Mint', 'Bright primary'],
        ['Purple', 'Bright primary'],
        ['Muted green', 'Muted green'],
        ['Muted accent', 'Muted accent'],
        ['__proto__', 'Bright primary'],
        ['Default', 'Default'],
    ])('restores the saved color %s as %s', (saved, expected) => {
        act(() => {
            localStorage.setItem('clowdy:mascot-appearance', JSON.stringify({ shape: 'Star', color: saved }));
            window.dispatchEvent(new Event('storage'));
        });
        expect(container.querySelector(`button[aria-label="${expected}"]`)?.getAttribute('aria-pressed')).toBe('true');
    });

    it('offers light, dark and system, with the current one pressed', () => {
        expect(['Light', 'Dark', 'System'].map(label => card(label).getAttribute('aria-pressed'))).toEqual([
            'false',
            'false',
            'true',
        ]);
    });

    it('applies a theme on click and presses its card', () => {
        act(() => card('Dark').click());

        expect(theme.set).toHaveBeenCalledWith('dark');
        expect(['Light', 'Dark', 'System'].map(label => card(label).getAttribute('aria-pressed'))).toEqual([
            'false',
            'true',
            'false',
        ]);
    });

    it('applies a theme from the keyboard with Enter or Space', () => {
        act(() => card('Light').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
        act(() => card('Dark').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })));

        expect(theme.set.mock.calls).toEqual([['light'], ['dark']]);
    });

    it('switches and remembers the side panel mode', () => {
        expect(card('Normal').getAttribute('aria-pressed')).toBe('true');
        act(() => card('Compact').click());
        expect([
            card('Compact').getAttribute('aria-pressed'),
            localStorage.getItem('clowdy:side-panel-labels'),
        ]).toEqual(['true', 'false']);
        act(() => root.unmount());
        root = createRoot(container);
        act(() => root.render(<Settings />));
        expect(card('Compact').getAttribute('aria-pressed')).toBe('true');
        act(() => card('Normal').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })));
        expect([card('Normal').getAttribute('aria-pressed'), localStorage.getItem('clowdy:side-panel-labels')]).toEqual(
            ['true', 'true']
        );
    });

    it('shows Light and Dark Reforma selectors in System mode, previews edits live, saves to account-synced custom themes, and cancels cleanly', () => {
        // System mode renders both Light and Dark scheme rows with Reforma selected by default.
        const lightSelect = container.querySelector<HTMLButtonElement>('button[aria-label="Light"]')!;
        const darkSelect = container.querySelector<HTMLButtonElement>('button[aria-label="Dark"]')!;
        expect(lightSelect.textContent).toContain('Reforma');
        expect(darkSelect.textContent).toContain('Reforma');

        // Clicking Edit on the Dark row opens the Linear-style editor and live-previews Dark mode.
        const editButtons = [...container.querySelectorAll('button')].filter(button => button.textContent === 'Edit');
        expect(editButtons).toHaveLength(2);
        act(() => editButtons[1].click());

        expect(container.textContent).toContain('Edit "Custom theme"');
        expect(document.documentElement.classList.contains('dark')).toBe(true);

        // Toggle separate sidebar colors and adjust contrast.
        const sidebarSwitch = container.querySelector<HTMLInputElement>(
            'input[role="switch"][aria-label="Use separate sidebar colors"]'
        )!;
        act(() => sidebarSwitch.click());
        expect(container.querySelector('button[aria-label="Sidebar background"]')).not.toBeNull();

        const slider = container.querySelector<HTMLInputElement>('input[type="range"][aria-label="Contrast"]')!;
        act(() => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(slider, '72');
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(document.documentElement.getAttribute('data-color-scheme')).toContain(',72,');

        // Cancel reverts preview without saving to localStorage.
        const cancelBtn = [...container.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!;
        act(() => cancelBtn.click());
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();
        expect(localStorage.getItem('clowdy:custom-themes')).toBeNull();

        // Re-open Edit on Light row, open Accent color bar popover, and Save changes.
        const freshEdits = [...container.querySelectorAll('button')].filter(button => button.textContent === 'Edit');
        act(() => freshEdits[0].click());
        const accentBar = container.querySelector<HTMLButtonElement>('button[aria-label="Accent"]')!;
        act(() => accentBar.click());
        expect(document.querySelector('input[type="range"][aria-label="Accent saturation"]')).not.toBeNull();
        expect(document.querySelector('input[type="range"][aria-label="Accent brightness"]')).not.toBeNull();
        expect(document.querySelector('input[type="range"][aria-label="Accent hue"]')).not.toBeNull();

        const saveBtn = [...container.querySelectorAll('button')].find(
            button => button.textContent === 'Save changes'
        )!;
        act(() => saveBtn.click());
        expect(localStorage.getItem('clowdy:custom-themes')).toContain('Custom theme');
        expect(lightSelect.textContent).toContain('Custom theme');
    });

    it('pastes Linear theme strings inside the editor and falls back to manual popover when clipboard read is denied', async () => {
        const readText = vi.fn(async () => '#121824,#4f8cf5,55');
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { readText, writeText: vi.fn(async () => undefined) },
        });

        const editBtn = [...container.querySelectorAll('button')].find(button => button.textContent === 'Edit')!;
        act(() => editBtn.click());

        const pasteBtn = [...container.querySelectorAll('button')].find(button =>
            button.textContent?.includes('Paste')
        )!;
        await act(async () => {
            pasteBtn.click();
            await Promise.resolve();
        });

        expect(readText).toHaveBeenCalledTimes(1);
        expect(document.documentElement.getAttribute('data-color-scheme')).toContain('d:#121824,#4F8CF5,55');
        expect(document.querySelector('input[placeholder*="BASE"]')).toBeNull();

        // Denied clipboard read opens the manual paste popover fallback.
        readText.mockRejectedValueOnce(new Error('denied'));
        await act(async () => {
            pasteBtn.click();
            await Promise.resolve();
        });
        expect(document.querySelector('input[placeholder*="BASE"]')).not.toBeNull();

        // Saving a pasted dark theme while editing an existing light custom theme must keep the original light theme intact.
        const saveBtn = [...container.querySelectorAll('button')].find(
            button => button.textContent === 'Save changes'
        )!;
        act(() => saveBtn.click());
        const savedList = JSON.parse(localStorage.getItem('clowdy:custom-themes') ?? '[]') as Array<{
            id: string;
            mode: string;
        }>;
        expect(savedList).toHaveLength(1);
        expect(savedList[0].mode).toBe('dark');
    });
});
