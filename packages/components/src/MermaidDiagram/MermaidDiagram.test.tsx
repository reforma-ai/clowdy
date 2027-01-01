// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Modal from '../Modal/Modal';
import { MermaidDiagram } from './MermaidDiagram';

const render = vi.hoisted(() => vi.fn());

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render } }));

let host: HTMLDivElement;
let root: Root;

const expandButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Open full screen"]');

function svgOf(image: HTMLImageElement | null | undefined) {
    const source = decodeURIComponent(image!.src.slice(image!.src.indexOf(',') + 1));
    return new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
}

beforeEach(() => {
    document.documentElement.style.setProperty('--color-background', '#123456');
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
});

afterEach(async () => {
    await act(async () => {
        await Promise.all(Modal.opened.map(modal => modal.close(false, { restoreFocus: false })));
    });
    act(() => root.unmount());
    host.remove();
    document.documentElement.style.removeProperty('--color-background');
});

describe('MermaidDiagram', () => {
    it('opens the diagram full screen on its own background, large enough to fill the screen', async () => {
        render.mockResolvedValue({
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-8 0 400 200" style="max-width: 400px"><g/></svg>',
        });
        act(() => root.render(<MermaidDiagram source="flowchart TD" />));
        expect(expandButton()).toBeNull();
        await vi.waitFor(() => expect(expandButton()).not.toBeNull());

        const inline = svgOf(host.querySelector('img'));
        expect(inline.getAttribute('width')).toBe('400');
        expect(inline.querySelector('rect')).toBeNull();

        act(() => expandButton()!.click());
        const opened = svgOf(document.querySelector<HTMLImageElement>('[data-slot="lightbox-zoom"] img'));
        expect(opened.getAttribute('viewBox')).toBe('-32 -24 448 248');
        expect(opened.getAttribute('width')).toBe('1344');
        expect(opened.hasAttribute('style')).toBe(false);
        expect(opened.firstElementChild?.getAttribute('style')).toContain('#123456');
    });

    it('keeps the viewer open while a changed diagram is drawn again', async () => {
        render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><g/></svg>' });
        act(() => root.render(<MermaidDiagram source="flowchart TD" />));
        await vi.waitFor(() => expect(expandButton()).not.toBeNull());
        act(() => expandButton()!.click());

        act(() => root.render(<MermaidDiagram source="flowchart LR" />));
        expect(expandButton()).toBeNull();
        expect(document.querySelector('[data-slot="lightbox-zoom"] img')).not.toBeNull();
    });

    it('offers no full screen for a diagram that cannot be drawn', async () => {
        render.mockRejectedValue(new Error('Parse error'));
        act(() => root.render(<MermaidDiagram source="flowchart" />));

        await vi.waitFor(() => expect(host.textContent).toContain('Diagram unavailable'));
        expect(expandButton()).toBeNull();
    });
});
