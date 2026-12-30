// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import PreviewBlock from './PreviewBlock';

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

const dialog = () => document.querySelector<HTMLElement>('[data-modal-window]');

describe('PreviewBlock', () => {
    it('holds execution in a loading plate while the preview fence is still streaming', async () => {
        await act(async () =>
            root.render(<PreviewBlock source="<div><h1>Draft</h1><script>run()" streaming fallback={null} />)
        );
        expect(container.querySelector('[data-slot="chat-preview"][data-streaming]')).not.toBeNull();
        expect(container.querySelector('iframe')).toBeNull();
    });

    it('renders a live sandboxed iframe inline, resizes on height messages, and expands into the modal', async () => {
        await act(async () =>
            root.render(
                <PreviewBlock
                    source="<div><h1>Usage heatmap</h1><p>Interactive body</p></div>"
                    streaming={false}
                    fallback={null}
                />
            )
        );
        const frame = container.querySelector('iframe')!;
        expect(frame).not.toBeNull();
        expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        expect(frame.getAttribute('src')).toBe('/preview-frame');
        expect(frame.dataset.ready).toBeUndefined();

        await act(async () => {
            window.dispatchEvent(
                new MessageEvent('message', {
                    data: { previewHeight: 280, previewWidth: 500 },
                    source: frame.contentWindow,
                })
            );
        });
        expect(frame.dataset.ready).toBe('true');
        expect(frame.style.height).toBe('280px');

        await act(async () => {
            window.dispatchEvent(
                new MessageEvent('message', {
                    data: { previewHeight: 2000 },
                    source: frame.contentWindow,
                })
            );
        });
        expect(frame.style.height).toBe('560px');

        const expand = container.querySelector<HTMLButtonElement>('button[aria-label="Expand preview"]')!;
        await act(async () => expand.click());
        expect(dialog()?.querySelector('h2')?.textContent).toBe('Usage heatmap');
        expect(dialog()?.querySelector('iframe')?.getAttribute('src')).toBe('/preview-frame');
    });

    it('still opens the live HTML frame in the modal when the fragment starts with plain text', async () => {
        await act(async () =>
            root.render(<PreviewBlock source="Summary text<div><b>Chart</b></div>" streaming={false} fallback={null} />)
        );
        const expand = container.querySelector<HTMLButtonElement>('button[aria-label="Expand preview"]')!;
        await act(async () => expand.click());
        expect(dialog()?.querySelector('iframe')?.getAttribute('src')).toBe('/preview-frame');
    });
});
