// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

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
