// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LabelChip, LabelChips } from './LabelChips';

import type { TaskLabel } from '@clowdy/protocol';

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
});

const label = (id: string, name: string, color: string): TaskLabel => ({ id, projectId: 'p', name, color });
const bug = label('l-bug', 'Bug', '#26b5ce');
const blocked = label('l-blocked', 'Blocked', '#eb5757');

const show = (node: React.ReactNode) => act(async () => root.render(node));
const chips = () => [...container.querySelectorAll<HTMLElement>('[data-label-id]')];

describe('LabelChip', () => {
    it('shows the name, with the label’s color as a dot set from its data, and an accessible name', async () => {
        await show(<LabelChip label={bug} />);

        const [chip] = chips();

        expect(chip.textContent).toBe('Bug');
        expect(chip.getAttribute('role')).toBe('img');
        expect(chip.getAttribute('aria-label')).toBe('Label Bug');
        expect(chip.title).toBe('Bug');
        // The dot is decoration: the name says everything, and its color is the one inline style.
        const dot = chip.querySelector<HTMLElement>('[aria-hidden]')!.firstElementChild as HTMLElement;

        expect(dot.style.backgroundColor).toMatch(/^(#26b5ce|rgb\(38, 181, 206\))$/);
    });

    it('keeps the full name in its title when it is long, and cuts it with the chip’s own ellipsis', async () => {
        const long = label('l-long', 'Waiting for the legal review of the rental terms', '#f2c94c');

        await show(<LabelChip label={long} />);

        expect(chips()[0].title).toBe(long.name);
        expect(chips()[0].textContent).toBe(long.name);
    });

    it('draws Blocked like any other label, in the color it has', async () => {
        await show(<LabelChip label={blocked} />);

        const dot = chips()[0].querySelector<HTMLElement>('[aria-hidden]')!.firstElementChild as HTMLElement;

        expect(chips()[0].getAttribute('aria-label')).toBe('Label Blocked');
        expect(dot.style.backgroundColor).toMatch(/^(#eb5757|rgb\(235, 87, 87\))$/);
    });
});

describe('LabelChips', () => {
    const many = ['One', 'Two', 'Three', 'Four', 'Five'].map((name, index) => label(`l-${index}`, name, '#5e6ad2'));

    it('draws nothing for no labels', async () => {
        await show(<LabelChips labels={[]} />);

        expect(container.innerHTML).toBe('');
    });

    it('draws up to three labels and then one +N chip that names the rest', async () => {
        await show(<LabelChips labels={many} />);

        expect(chips().map(chip => chip.textContent)).toEqual(['One', 'Two', 'Three']);

        const more = container.querySelector<HTMLElement>('[data-label-more]')!;

        expect(more.textContent).toBe('+2');
        expect(more.getAttribute('aria-label')).toBe('2 more labels: Four, Five');
        expect(more.title).toBe('Four, Five');
    });

    it('draws exactly the cap with no +N chip, and says "1 more label" for one', async () => {
        await show(<LabelChips labels={many.slice(0, 3)} />);

        expect(container.querySelector('[data-label-more]')).toBeNull();

        await show(<LabelChips labels={many.slice(0, 4)} />);

        expect(container.querySelector('[data-label-more]')!.getAttribute('aria-label')).toBe('1 more label: Four');
    });
});
