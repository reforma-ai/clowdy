// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { buttonNamed, press, settle } from '../remote/testing';
import { backends } from './backendsStore';
import { SharedHistory } from './SharedHistory';
import { LOCAL, mockBackends, ok } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('reads existing user and assistant messages without any write request', async () => {
    const path = '/v1/spaces/space/chats';
    const bridge = mockBackends([LOCAL], {
        [`GET ${path}`]: ok([{ id: 'chat', title: 'Archived work', state: 'ready' }]),
        [`GET ${path}/chat/items?after=0`]: ok({
            seq: 3,
            items: [
                { itemId: 'one', item: { body: { kind: 'user', text: 'Original question' } } },
                { itemId: 'two', item: { body: { kind: 'assistant', text: 'Archived answer' } } },
                { itemId: 'three', item: null },
            ],
        }),
    });
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <SharedHistory choice={{ connection: LOCAL, space: { id: 'space', name: 'Space', teamId: 'team' } }} />
            )
        );
        await press(buttonNamed(container, 'Read chat history'));
        await settle();
        await press(container.querySelector<HTMLElement>('[role="option"]')!);
        await settle();
        expect(container.textContent).toContain('Original question');
        expect(container.textContent).toContain('Archived answer');
        expect(bridge.request.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
    }
});
