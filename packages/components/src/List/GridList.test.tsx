// @vitest-environment happy-dom
import { act, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { GridList, GridListItem } from './GridList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('puts the description of a stacked row under its label, and at the row end otherwise', async () => {
    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);

    await act(async () =>
        root.render(
            <GridList aria-label="Rows">
                <GridListItem id="plain" textValue="plain" description="Plain note">
                    Plain
                </GridListItem>
                <GridListItem id="stacked" textValue="stacked" description="Stacked note" stacked>
                    Stacked
                </GridListItem>
            </GridList>
        )
    );

    const sibling = (row: string, note: string) => {
        const description = [...element.querySelectorAll(`[data-key="${row}"] span`)].find(
            span => span.textContent === note
        );

        return description?.previousElementSibling?.textContent;
    };

    expect([sibling('plain', 'Plain note'), sibling('stacked', 'Stacked note')]).toEqual([undefined, 'Stacked']);
    await act(async () => root.unmount());
    element.remove();
});

it('draws only the rows in view and a few past them when virtualized, and hands its element to `ref`', async () => {
    // happy-dom has no layout: the list measures a 300px view.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);

    const element = document.createElement('div');
    document.body.append(element);
    const root = createRoot(element);
    const ref = createRef<HTMLDivElement>();
    const items = Array.from({ length: 500 }, (_, index) => ({ id: `row-${index}`, name: `Row ${index}` }));

    await act(async () =>
        root.render(
            <GridList aria-label="Rows" ref={ref} items={items} virtualized>
                {item => <GridListItem textValue={item.name}>{item.name}</GridListItem>}
            </GridList>
        )
    );

    const drawn = element.querySelectorAll('[role="row"]').length;

    expect(ref.current?.getAttribute('aria-label')).toBe('Rows');
    expect(ref.current?.hasAttribute('data-virtualized')).toBe(true);
    // 300px of 32px rows, and 240px past the edge the list does not scroll from yet.
    expect(drawn).toBeGreaterThan(300 / 32);
    expect(drawn).toBeLessThan(50);
    await act(async () => root.unmount());
    element.remove();
    vi.restoreAllMocks();
});
