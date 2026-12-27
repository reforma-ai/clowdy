import { expect, it } from 'vitest';

import { browserHistory } from './browserHistory';

import type { BrowserTabState } from '../../bridge/browser';

function tab(id: string, path: string): BrowserTabState {
    return {
        id,
        title: path,
        url: `https://example.test/${path}`,
        loading: false,
        error: null,
        canGoBack: false,
        canGoForward: false,
    };
}

it('keeps the latest visit first when closing its tab selects a previously visited page', () => {
    const history = browserHistory({}, 'space');
    const first = tab('one', 'first');
    const next = tab('two', 'next');
    history.recordSelectedTab({ selectedId: 'one', tabs: [first] });
    history.recordSelectedTab({ selectedId: 'two', tabs: [first, next] });
    history.recordSelectedTab({ selectedId: 'one', tabs: [first] });

    expect(history.snapshot().map(page => page.url)).toEqual([
        'https://example.test/next',
        'https://example.test/first',
    ]);
});

it('keeps recent pages within their browsing connection and Space', () => {
    const desktop = {};
    const page = tab('one', 'first');
    browserHistory(desktop, 'space').recordSelectedTab({ selectedId: 'one', tabs: [page] });

    expect([browserHistory({}, 'space').snapshot(), browserHistory(desktop, 'other').snapshot()]).toEqual([[], []]);
});
