// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EstimateProperty, PriorityProperty } from './PriorityProperty';
import { PriorityMark } from './taskPriority';

import type { ReactNode } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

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

const pointer = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, detail: 1 };

const press = (element: Element) =>
    act(async () => {
        element.dispatchEvent(new PointerEvent('pointerdown', pointer));
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(new PointerEvent('pointerup', pointer));
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
    });

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 80));
    });

async function render(node: ReactNode) {
    await act(async () => root.render(node));
}

const pill = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label^="${name},"]`)!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
const search = () => document.querySelector<HTMLInputElement>('input[type="text"]')!;

async function key(key: string) {
    await act(async () => {
        search().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
}

describe('the Priority pill', () => {
    it('says "Priority" in the muted tone for none, and the priority once set', async () => {
        await render(<PriorityProperty priority={undefined} onChange={() => {}} />);

        expect(pill('Priority').textContent).toBe('Priority');
        expect(pill('Priority').getAttribute('aria-label')).toBe('Priority, None');
        expect(pill('Priority').hasAttribute('data-empty')).toBe(true);

        await render(<PriorityProperty priority="high" onChange={() => {}} />);

        expect(pill('Priority').textContent).toBe('High');
        expect(pill('Priority').hasAttribute('data-empty')).toBe(false);
    });

    it('lists No priority and Urgent to Low, each with its key 0 to 4, the current one checked', async () => {
        await render(<PriorityProperty priority="medium" onChange={() => {}} />);
        await press(pill('Priority'));
        await settle();

        expect(rows().map(row => row.textContent)).toEqual(['No priority0', 'Urgent1', 'High2', 'Medium3', 'Low4']);
        expect(rows()[3].querySelector('[aria-label="Current"]')).not.toBeNull();
    });

    it('picks a priority by its number key, and clears it with 0', async () => {
        const onChange = vi.fn();

        await render(<PriorityProperty priority="low" onChange={onChange} />);
        await press(pill('Priority'));
        await settle();
        await key('1');

        expect(onChange).toHaveBeenLastCalledWith('urgent');
        expect(rows()).toHaveLength(0);

        await press(pill('Priority'));
        await settle();
        await key('0');

        expect(onChange).toHaveBeenLastCalledWith(null);
    });

    it('does not send the priority the task has already', async () => {
        const onChange = vi.fn();

        await render(<PriorityProperty priority="high" onChange={onChange} />);
        await press(pill('Priority'));
        await settle();
        await key('2');

        expect(onChange).not.toHaveBeenCalled();
    });

    it('only shows the priority without onChange', async () => {
        await render(<PriorityProperty priority="urgent" />);

        expect(container.querySelector('button')).toBeNull();
        expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Priority, Urgent');
    });
});

describe('the Estimate pill', () => {
    it('lists No estimate and XS to XL, and sets the size picked', async () => {
        const onChange = vi.fn();

        await render(<EstimateProperty estimate={undefined} onChange={onChange} />);

        expect(pill('Estimate').textContent).toBe('Estimate');

        await press(pill('Estimate'));
        await settle();

        expect(rows().map(row => row.textContent)).toEqual(['No estimate', 'XS', 'S', 'M', 'L', 'XL']);

        await press(rows()[3]);

        expect(onChange).toHaveBeenCalledWith('m');
    });
});

describe('the priority mark of a card or a row', () => {
    it('names the priority, and draws nothing for none', async () => {
        await render(<PriorityMark priority="urgent" />);

        expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Priority Urgent');

        await render(<PriorityMark priority={undefined} />);

        expect(container.innerHTML).toBe('');
    });
});
