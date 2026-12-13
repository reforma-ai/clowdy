// @vitest-environment happy-dom
import { getLocale, setLocale } from '@clowdy/i18n';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutopilotToggle } from './AutopilotToggle';

import type { ChatMode } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Autopilot"]')!;

const draw = (mode: ChatMode, onChange = vi.fn(), isDisabled = false, appliesLater = false) =>
    act(async () =>
        root.render(
            <AutopilotToggle mode={mode} onChange={onChange} isDisabled={isDisabled} appliesLater={appliesLater} />
        )
    );

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = '';
});

describe('AutopilotToggle', () => {
    it.each([
        ['en', 'Autopilot'],
        ['es', 'Autopilot'],
        ['ru', 'Автопилот'],
    ] as const)('shows the feature name with On or Off in %s', async (locale, name) => {
        const previous = getLocale();
        try {
            setLocale(locale);
            await draw('autopilot');
            const button = () => container.querySelector(`button[aria-label="${name}"]`);
            expect(button()?.textContent).toBe(`${name}On`);
            expect(button()?.querySelectorAll('svg')).toHaveLength(1);

            await draw('default');
            expect(button()?.textContent).toBe(`${name}Off`);
        } finally {
            act(() => setLocale(previous));
        }
    });

    it('is pressed in autopilot and not in the other mode', async () => {
        await draw('autopilot');
        expect(toggle().getAttribute('aria-pressed')).toBe('true');

        await draw('default');
        expect(toggle().getAttribute('aria-pressed')).toBe('false');
    });

    it('turns the mode over when it is pressed', async () => {
        const onChange = vi.fn();

        await draw('autopilot', onChange);
        await act(async () => toggle().click());
        expect(onChange).toHaveBeenLastCalledWith('default');

        await draw('default', onChange);
        await act(async () => toggle().click());
        expect(onChange).toHaveBeenLastCalledWith('autopilot');
    });

    it('stays as it is when the mode cannot change', async () => {
        const onChange = vi.fn();

        await draw('autopilot', onChange, true);
        await act(async () => toggle().click());

        expect(toggle().disabled).toBe(true);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('explains what Autopilot does, in either state, when it is reached with the keyboard, and when a change applies only while the orchestrator works', async () => {
        const reach = () =>
            act(async () => {
                toggle().blur();
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
                toggle().focus();
            });
        const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;

        await draw('default');
        await reach();
        expect(tooltip()).toContain('Autopilot mode decides on its own and orchestrates tasks and agents');
        expect(tooltip()).toContain('stops only when it needs something from you');
        expect(tooltip()).not.toContain('Off');
        expect(tooltip()).not.toContain('next message');

        await draw('default', vi.fn(), false, true);
        await reach();
        expect(tooltip()).toContain('A change applies from the next message');
    });
});
