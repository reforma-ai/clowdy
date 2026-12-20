// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { Markdown } from '../Markdown';
import { StreamLinksContext } from '../StreamLinks';

import type { EngineId } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('renders a known chat reference with its provider mark and leaves a missing reference as code', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const onOpenChat = vi.fn();
    const draw = async (title: string, engine?: EngineId) =>
        act(async () =>
            root.render(
                <StreamLinksContext
                    value={{
                        chatOfId: id => (id === 'cht_1' ? { id, title, engine } : undefined),
                        onOpenChat,
                    }}
                >
                    <Markdown text={'See `cht_1` and `cht_missing`'} fromPerson />
                </StreamLinksContext>
            )
        );
    try {
        await draw('Review the API', 'claude');
        const chip = container.querySelector('button')!;
        expect(chip.textContent).toBe('Review the API');
        expect(chip.querySelector('[data-provider="claude"]')).not.toBeNull();
        expect(container.querySelector('code')?.textContent).toBe('cht_missing');
        act(() => chip.click());
        expect(onOpenChat).toHaveBeenCalledWith('cht_1');
        await draw('Review the new API');
        expect(container.querySelector('button')?.textContent).toBe('Review the new API');
        expect(container.querySelector('button [data-provider]')).toBeNull();
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});
