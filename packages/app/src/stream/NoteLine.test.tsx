// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { NoteLine } from './NoteLine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('shows a background command as an expandable tool line', async () => {
    window.matchMedia = ((query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const command = 'cd /a/very/long/path && bun run build';

    try {
        await act(async () => root.render(<NoteLine text={`Background command finished: ${command}`} at={0} />));
        const button = container.querySelector('button')!;
        expect(button.textContent).toContain('Background command finished');
        expect(button.querySelector('code')?.textContent).toBe(command);
        expect(container.querySelector('pre')).toBeNull();
        await act(async () => button.click());
        expect(container.querySelector('pre')?.textContent).toBe(`$ ${command}`);
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});

it('keeps other system notes as plain lines', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(<NoteLine text="Monitor ended: check" at={0} />));
        expect(container.textContent).toBe('Monitor ended: check');
        expect(container.querySelector('button')).toBeNull();
    } finally {
        act(() => root.unmount());
    }
});
