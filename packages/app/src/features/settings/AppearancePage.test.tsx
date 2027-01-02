// @vitest-environment happy-dom

import { Modal } from '@clowdy/components/Modal';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTheme } from '../../theme';
import { spaceSwitcher } from '../agents/spaceSwitcherPreference';
import { INFO_PANEL_BLOCKS, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { panelMemory } from '../sidePanel/panelMemoryPreference';
import { railLabels } from '../sidePanel/railLabelsPreference';
import { AppearancePage } from './AppearancePage';
import { named } from './accessibleName';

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
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    localStorage.removeItem('clowdy:mascot-appearance');
    localStorage.removeItem('clowdy:side-panel-memory');
    localStorage.removeItem('clowdy:color-scheme');
    localStorage.removeItem('clowdy:custom-themes');
    window.desktop = undefined;
    initTheme();
    alwaysShowInfo.setEnabled(true);
    infoPanelPreferences.reset();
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

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    alwaysShowInfo.setEnabled(true);
    infoPanelPreferences.reset();
    railLabels.setShown(true);
    spaceSwitcher.setMode('selector');
    panelMemory.setMode('place');
    localStorage.removeItem('clowdy:side-panel-memory');
});

describe('AppearancePage', () => {
    it('places the always-show-info switch in the side panel section and saves changes', () => {
        const heading = [...container.querySelectorAll('h2')].find(element => element.textContent === 'Side panel')!;
        const section = heading.closest('section')!;
        const toggle = named<HTMLInputElement>(section, 'input', 'Always show chat info')!;
        expect(toggle).not.toBeNull();
        expect(toggle.checked).toBe(true);
        act(() => toggle.click());
        expect(alwaysShowInfo.enabled).toBe(false);
        expect(localStorage.getItem('clowdy:always-show-chat-info')).toBe('false');
        alwaysShowInfo.setEnabled(true);
    });

    it('opens the Info panel sections dialog from the Info row in Side panel', async () => {
        const infoRow = container.querySelector('[data-settings-search-id="appearance.info-panel-sections"]')!;
        expect(infoRow).not.toBeNull();
        // While Always show chat info is on, the Info row stays full contrast (not data-dimmed) so Configure remains clear.
        expect(infoRow.closest('[role="listitem"]')?.hasAttribute('data-dimmed')).toBe(false);

        const configureButton = infoRow.querySelector<HTMLButtonElement>('button[aria-label="Info panel sections"]')!;
        expect(configureButton.textContent).toBe('Configure');
        await act(async () => configureButton.click());

        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog).not.toBeNull();

        const contextSwitch = named<HTMLInputElement>(dialog, 'input', 'Context usage')!;
        expect(contextSwitch.checked).toBe(true);
        act(() => contextSwitch.click());
        expect(infoPanelPreferences.isShown('context')).toBe(false);
        expect(contextSwitch.checked).toBe(false);

        const sortable = dialog.querySelector('[aria-label="Info panel sections"]')!;
        const items = [...sortable.querySelectorAll<HTMLInputElement>('input[type="checkbox"][role="switch"]')];
        expect(items).toHaveLength(INFO_PANEL_BLOCKS.length);

        const lastRunSwitch = named<HTMLInputElement>(sortable, 'input', 'Last run')!;
        expect(lastRunSwitch.checked).toBe(false);
        act(() => lastRunSwitch.click());
        expect(infoPanelPreferences.isShown('lastRun')).toBe(true);

        const changesHandle = sortable.querySelector<HTMLButtonElement>('button[aria-label="Reorder Source control"]')!;
        act(() => {
            changesHandle.focus();
            changesHandle.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
            );
        });
        expect(infoPanelPreferences.order.slice(0, 2)).toEqual(['commands', 'changes']);

        const resetButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === 'Reset'
        )!;
        await act(async () => resetButton.click());
        expect(infoPanelPreferences.isShown('context')).toBe(true);
        expect(infoPanelPreferences.isShown('lastRun')).toBe(false);
        expect(infoPanelPreferences.order.slice(0, 2)).toEqual(['changes', 'commands']);

        const doneButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === 'Done'
        )!;
        await act(async () => doneButton.click());
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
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
    it('defaults to the tilted square in the theme color and maps the removed cloud to flower', () => {
        const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        expect(button('Tilted square').getAttribute('aria-pressed')).toBe('true');
        expect(button('Default').getAttribute('aria-pressed')).toBe('true');
        expect(button('Bright primary')).toBeNull();
        act(() => {
            localStorage.setItem('clowdy:mascot-appearance', JSON.stringify({ shape: 'Cloud', color: 'Pink' }));
            window.dispatchEvent(new Event('storage'));
        });
        expect(button('Flower').getAttribute('aria-pressed')).toBe('true');
        expect(button('Pink').getAttribute('aria-pressed')).toBe('true');
    });

    it('offers the five shapes and a no-mascot choice', () => {
        const group = container.querySelector('[role="group"][aria-label="Mascot shape"]')!;
        expect([...group.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual([
            'Triangle',
            'Circle',
            'Tilted square',
            'Star',
            'Flower',
            'None',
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

    it('hides colors while the mascot is off and restores its color when a shape is chosen', () => {
        const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        const colors = () => container.querySelector('[aria-label="Mascot color"]');
        act(() => {
            button('Pink').click();
            button('None').click();
        });
        expect(colors()).toBeNull();
        act(() => root.unmount());
        root = createRoot(container);
        act(() => root.render(<Settings />));
        expect([button('None').getAttribute('aria-pressed'), colors()]).toEqual(['true', null]);

        act(() => button('Star').click());
        expect([
            button('Star').getAttribute('aria-pressed'),
            button('Pink').getAttribute('aria-pressed'),
            button('Pink').disabled,
        ]).toEqual(['true', 'true', false]);
    });

    it.each([
        ['Orange', 'Default'],
        ['Yellow', 'Default'],
        ['Mint', 'Default'],
        ['Purple', 'Default'],
        ['Bright primary', 'Default'],
        ['Muted green', 'Muted green'],
        ['Muted accent', 'Muted accent'],
        ['__proto__', 'Default'],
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

    it('shows Light and Dark Reforma selectors in System mode and saves one custom theme per mode immediately', () => {
        // System mode renders both Light and Dark scheme rows with Reforma selected by default.
        const lightSelect = container.querySelector<HTMLButtonElement>('button[aria-label="Light"]')!;
        const darkSelect = container.querySelector<HTMLButtonElement>('button[aria-label="Dark"]')!;
        expect(lightSelect.textContent).toContain('Reforma');
        expect(darkSelect.textContent).toContain('Reforma');

        // Clicking Refine as custom on the Dark row opens the 3-knob editor directly beneath Dark and previews Dark mode.
        const refineButtons = [
            ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Refine as custom"]'),
        ];
        expect(refineButtons).toHaveLength(2);
        expect(refineButtons[0].getAttribute('data-variant')).toBe('filling');
        expect(refineButtons[1].getAttribute('data-variant')).toBe('filling');
        act(() => refineButtons[1].click());

        expect(document.documentElement.classList.contains('dark')).toBe(true);
        expect(container.querySelector('input[aria-label="Theme name"]')).toBeNull();

        // Adjusting contrast saves directly into the single Custom dark slot and updates the tooltip/label to Refine.
        const slider = container.querySelector<HTMLInputElement>('input[type="range"][aria-label="Contrast"]')!;
        expect(darkSelect.compareDocumentPosition(slider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        act(() => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(slider, '72');
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(document.documentElement.getAttribute('data-color-scheme')).toContain(',72');
        expect(JSON.parse(localStorage.getItem('clowdy:custom-themes') ?? '{}')).toEqual({
            dark: { base: '#242526', accent: '#d97348', contrast: 72 },
        });
        expect(darkSelect.textContent).toContain('Custom');
        expect(refineButtons[1].getAttribute('aria-label')).toBe('Refine');
        expect(refineButtons[0].getAttribute('aria-label')).toBe('Refine as custom');

        // Closing the editor restores the active OS mode while keeping the saved Dark theme intact.
        act(() => refineButtons[1].click());
        expect(document.documentElement.classList.contains('dark')).toBe(false);
        expect(JSON.parse(localStorage.getItem('clowdy:custom-themes') ?? '{}').dark?.contrast).toBe(72);

        // Opening Refine as custom on Light row renders the editor directly below Light (before Dark) and opens Accent picker.
        act(() => refineButtons[0].click());
        const lightSlider = container.querySelector<HTMLInputElement>('input[type="range"][aria-label="Contrast"]')!;
        expect(lightSelect.compareDocumentPosition(lightSlider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(lightSlider.compareDocumentPosition(darkSelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        const accentSwatch = container.querySelector<HTMLButtonElement>('button[aria-label*="Accent"]')!;
        act(() => accentSwatch.click());
        expect(document.querySelector('[aria-label*="Accent saturation"]')).not.toBeNull();
        expect(document.querySelector('[aria-label*="Accent hue"]')).not.toBeNull();
    });

    it('pastes Linear theme strings from the row menu and falls back to manual popover when clipboard read is denied', async () => {
        const readText = vi.fn(async () => '#121824,#4f8cf5,55');
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { readText, writeText: vi.fn(async () => undefined) },
        });

        const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="theme actions"]')!;
        act(() => moreBtn.click());
        const pasteItem = [...document.querySelectorAll('[role="menuitem"]')].find(el =>
            el.textContent?.includes('Paste')
        ) as HTMLElement;
        await act(async () => {
            pasteItem.click();
            await Promise.resolve();
        });

        expect(readText).toHaveBeenCalledTimes(1);
        expect(document.documentElement.getAttribute('data-color-scheme')).toContain('d:#121824,#4F8CF5,55');
        expect(document.querySelector('input[placeholder*="BASE"]')).toBeNull();

        expect(JSON.parse(localStorage.getItem('clowdy:custom-themes') ?? '{}')).toEqual({
            dark: { base: '#121824', accent: '#4f8cf5', contrast: 55 },
        });

        // Denied clipboard read opens the manual paste popover fallback.
        readText.mockRejectedValueOnce(new Error('denied'));
        act(() => moreBtn.click());
        const pasteItem2 = [...document.querySelectorAll('[role="menuitem"]')].find(el =>
            el.textContent?.includes('Paste')
        ) as HTMLElement;
        await act(async () => {
            pasteItem2.click();
            await Promise.resolve();
        });
        expect(document.querySelector('input[placeholder*="BASE"]')).not.toBeNull();
    });

    it('shows the Window translucency slider inside the custom editor when desktop material is available and syncs it in custom themes', () => {
        // Without desktop material, opening the custom editor shows Contrast but omits the translucency slider.
        const initialRefine = container.querySelector<HTMLButtonElement>('button[aria-label="Refine as custom"]')!;
        act(() => initialRefine.click());
        expect(container.querySelector('input[aria-label="Contrast"]')).not.toBeNull();
        expect(container.querySelector('input[aria-label="Window translucency"]')).toBeNull();

        window.desktop = { material: true } as unknown as typeof window.desktop;
        act(() => root.unmount());
        root = createRoot(container);
        act(() => root.render(<Settings />));

        // Not shown as a standalone row outside the custom editor.
        expect(container.querySelector('input[aria-label="Window translucency"]')).toBeNull();

        // Opening Refine as custom on Light shows the slider inside the custom editor.
        const refineButtons = [
            ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Refine as custom"]'),
        ];
        act(() => refineButtons[0].click());

        const slider = container.querySelector<HTMLInputElement>('input[aria-label="Window translucency"]')!;
        expect(slider).not.toBeNull();
        expect(slider.value).toBe('40');
        expect(container.querySelector('button[aria-label="Use theme default"]')).toBeNull();

        act(() => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setter.call(slider, '10');
            slider.dispatchEvent(new Event('input', { bubbles: true }));
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(document.documentElement.style.getPropertyValue('--window-material-tint')).toBe('90%');
        expect(JSON.parse(localStorage.getItem('clowdy:custom-themes') ?? '{}')).toEqual({
            light: { base: '#f8f7f5', accent: '#d97348', contrast: 40, translucency: 10 },
        });
        expect(localStorage.getItem('clowdy:window-translucency')).toBeNull();

        const resetBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Use theme default"]')!;
        expect(resetBtn).not.toBeNull();
        act(() => resetBtn.click());
        expect(document.documentElement.style.getPropertyValue('--window-material-tint')).toBe('');
        expect(JSON.parse(localStorage.getItem('clowdy:custom-themes') ?? '{}')).toEqual({
            light: { base: '#f8f7f5', accent: '#d97348', contrast: 40 },
        });
        expect(container.querySelector('button[aria-label="Use theme default"]')).toBeNull();
    });
});
