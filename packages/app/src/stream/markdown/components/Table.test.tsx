// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { StreamdownTable } from './Table';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('starts wrapped and toggles wrapping independently for each table', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
        root.render(
            <>
                <StreamdownTable />
                <StreamdownTable />
            </>
        )
    );
    const buttons = container.querySelectorAll('button');
    const tables = container.querySelectorAll('table');

    expect([
        buttons[0].dataset.variant,
        buttons[0].getAttribute('aria-pressed'),
        tables[0].dataset.wrap,
        tables[1].dataset.wrap,
    ]).toEqual(['filling', 'true', 'true', 'true']);

    await act(async () => buttons[0].click());
    expect([buttons[0].getAttribute('aria-pressed'), tables[0].dataset.wrap, tables[1].dataset.wrap]).toEqual([
        'false',
        'false',
        'true',
    ]);

    await act(async () => buttons[0].click());
    expect(tables[0].dataset.wrap).toBe('true');
    await act(async () => root.unmount());
    container.remove();
});
