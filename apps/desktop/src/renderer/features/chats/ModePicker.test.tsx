// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ModePicker } from './ModePicker';

import type { ChatMode } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const pill = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Mode:"]')!;
const rows = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]')];

/** A press with a mouse: what React Aria opens a menu on. */
async function open(trigger: HTMLElement) {
    await act(async () => {
        trigger.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        trigger.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        trigger.click();
    });
}

const draw = (mode: ChatMode, onPick = vi.fn(), isDisabled = false) =>
    act(async () => root.render(<ModePicker mode={mode} onPick={onPick} isDisabled={isDisabled} />));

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

describe('ModePicker', () => {
    it('is a pill that names the mode', async () => {
        await draw('autopilot');

        expect(pill().textContent).toBe('Hands-off');

        await draw('default');
        expect(pill().textContent).toBe('Hands-on');
    });

    it('opens both modes, each with what it does, the chosen one ticked', async () => {
        await draw('default');
        await open(pill());

        expect(rows().map(row => row.textContent)).toEqual([
            expect.stringContaining('Hands-off'),
            expect.stringContaining('Hands-on'),
        ]);
        expect(rows()[0].textContent).toContain('Decides on its own and reports what it chose');
        expect(rows()[1].textContent).toContain('Settles decisions with you, then builds as agreed');
        expect(rows().map(row => row.getAttribute('aria-checked'))).toEqual(['false', 'true']);
        expect(rows().map(row => row.querySelectorAll('svg').length)).toEqual([1, 2]);
    });

    it('picks the other mode, and says nothing when the chosen one is picked again', async () => {
        const onPick = vi.fn();

        await draw('autopilot', onPick);
        await open(pill());
        await act(async () => rows()[0].click());
        expect(onPick).not.toHaveBeenCalled();

        await open(pill());
        await act(async () => rows()[1].click());
        expect(onPick).toHaveBeenCalledWith('default');
    });

    it('stays shut when the mode cannot change', async () => {
        await draw('autopilot', vi.fn(), true);
        await open(pill());

        expect(pill().disabled).toBe(true);
        expect(rows()).toHaveLength(0);
    });
});
