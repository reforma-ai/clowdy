// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ScreenLoader } from './ScreenLoader';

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

describe('ScreenLoader', () => {
    it('renders a compact xs loader inline with its stage label by default', async () => {
        await act(async () => root.render(<ScreenLoader label="Loading chats…" />));

        const status = container.querySelector('[role="status"]');
        const mark = status?.querySelector('[data-size]');

        expect(status?.textContent).toBe('Loading chats…');
        expect(status?.getAttribute('aria-label')).toBeNull();
        expect(mark?.getAttribute('data-size')).toBe('xs');
    });

    it('announces common loading when no label is passed and honors an explicit size', async () => {
        await act(async () => root.render(<ScreenLoader size="md" fullScreen />));

        const status = container.querySelector('[role="status"]');
        const mark = status?.querySelector('[data-size]');

        expect(status?.getAttribute('aria-label')).toBe('Loading');
        expect(mark?.getAttribute('data-size')).toBe('md');
    });
});
