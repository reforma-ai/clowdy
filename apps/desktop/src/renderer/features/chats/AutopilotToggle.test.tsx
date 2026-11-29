// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AutopilotToggle } from './AutopilotToggle';

import type { ChatMode } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const toggle = () => container.querySelector<HTMLInputElement>('input[role="switch"]')!;

const draw = (mode: ChatMode, onChange = vi.fn(), isDisabled = false) =>
    act(async () => root.render(<AutopilotToggle mode={mode} onChange={onChange} isDisabled={isDisabled} />));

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
    it('is a switch named Autopilot, with its icon before the name', async () => {
        await draw('autopilot');

        const label = container.querySelector('label')!;

        expect(label.textContent).toBe('Autopilot');
        expect(label.querySelectorAll('svg')).toHaveLength(1);
        expect(toggle().getAttribute('role')).toBe('switch');
    });

    it('is on in autopilot and off in the other mode', async () => {
        await draw('autopilot');
        expect(toggle().checked).toBe(true);

        await draw('default');
        expect(toggle().checked).toBe(false);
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
});
