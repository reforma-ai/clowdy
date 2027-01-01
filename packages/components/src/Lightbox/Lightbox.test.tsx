// @vitest-environment happy-dom
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Modal from '../Modal/Modal';
import { Lightbox, LightboxHost, type LightboxImage } from './Lightbox';

// Browsers mark a cancelled animation's `finished` rejection as handled; happy-dom does not.
const cancelAnimation = Animation.prototype.cancel;

Animation.prototype.cancel = function (this: Animation) {
    this.finished.catch(() => undefined);
    cancelAnimation.call(this);
};

let host: HTMLDivElement;
let root: Root;

async function nextFrame() {
    await act(async () => {
        await new Promise(resolve => requestAnimationFrame(resolve));
    });
}

async function closeAll() {
    await act(async () => {
        await Promise.all(Modal.opened.map(modal => modal.close(false, { restoreFocus: false })));
    });
}

const GALLERY: LightboxImage[] = ['a', 'b', 'c'].map(name => ({
    src: `https://cdn.test/${name}.png`,
    alt: `Image ${name}`,
    ...(name === 'b' ? { description: 'About b' } : {}),
}));

async function render(src: string, isOpen = true, gallery?: LightboxImage[]) {
    act(() => {
        root.render(<Lightbox src={src} alt="Preview" isOpen={isOpen} gallery={gallery} />);
    });
    await nextFrame();
}

function thumbs(): HTMLButtonElement[] {
    return [...document.body.querySelectorAll<HTMLButtonElement>('[data-slot="lightbox-thumb"]')];
}

function activeThumb(): number {
    return thumbs().findIndex(thumb => thumb.hasAttribute('aria-current'));
}

function pressKey(key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });

    act(() => {
        document.body.dispatchEvent(event);
    });

    return event;
}

function clickThumb(position: number) {
    act(() => {
        thumbs()[position]?.click();
    });
}

function stage(): HTMLElement {
    const element = document.body.querySelector('[data-status]');

    if (!(element instanceof HTMLElement)) {
        throw new Error('missing lightbox stage');
    }

    return element;
}

function image(): HTMLImageElement {
    const element = stage().querySelector('img');

    if (!element) {
        throw new Error('missing lightbox image');
    }

    return element;
}

function spinner(): Element | null {
    return document.body.querySelector('[role="status"]');
}

function fire(type: 'load' | 'error') {
    act(() => {
        image().dispatchEvent(new Event(type));
    });
}

async function touch(type: 'touchstart' | 'touchmove' | 'touchend', points: [number, number][]) {
    const event = new Event(type, { bubbles: true, cancelable: true });

    Object.assign(event, { touches: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
    await act(async () => void image().dispatchEvent(event));

    return event;
}

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(async () => {
    vi.restoreAllMocks();
    act(() => root.unmount());
    await closeAll();
    host.remove();
});

describe('Lightbox', () => {
    it('shows a spinner until the image loads', async () => {
        await render('https://cdn.test/a.png');

        expect(spinner()).not.toBeNull();

        fire('load');

        expect(spinner()).toBeNull();
        expect(stage().dataset.status).toBe('loaded');
    });

    it('shows a message instead of a blank stage when the image fails', async () => {
        await render('https://cdn.test/broken.png');
        fire('error');

        expect(spinner()).toBeNull();
        expect(stage().dataset.status).toBe('error');
        expect(stage().querySelector('[role="alert"]')?.textContent?.trim()).toBeTruthy();
    });

    it('tries a failed image again when it is reopened', async () => {
        await render('https://cdn.test/broken.png');
        fire('error');
        await render('https://cdn.test/broken.png', false);
        await closeAll();
        await render('https://cdn.test/broken.png');

        expect(stage().dataset.status).toBe('loading');
        expect(spinner()).not.toBeNull();
    });

    it('loads again for each new src while open', async () => {
        await render('https://cdn.test/a.png');
        fire('load');

        await render('https://cdn.test/b.png');
        expect(spinner()).not.toBeNull();
        fire('load');
        expect(spinner()).toBeNull();

        await render('https://cdn.test/a.png');
        expect(spinner()).not.toBeNull();
    });

    it('shows an image that finished loading before it mounted', async () => {
        vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
        vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(640);

        await render('https://cdn.test/cached.png');

        expect(spinner()).toBeNull();
        expect(stage().dataset.status).toBe('loaded');
    });

    describe('with a gallery', () => {
        it('lists a thumbnail per image, marks the open one and shows another when it is clicked', async () => {
            await render(GALLERY[1]!.src, true, GALLERY);

            expect(thumbs()).toHaveLength(3);
            expect(activeThumb()).toBe(1);
            expect(image().src).toBe(GALLERY[1]!.src);
            expect(image().alt).toBe('Image b');

            clickThumb(2);
            expect(activeThumb()).toBe(2);
            expect(image().src).toBe(GALLERY[2]!.src);

            clickThumb(0);
            expect(image().src).toBe(GALLERY[0]!.src);
        });

        it('keeps the selected image when earlier previews arrive or disappear', async () => {
            await render(GALLERY[0]!.src, true, [GALLERY[0]!, GALLERY[2]!]);
            clickThumb(1);
            await render(GALLERY[0]!.src, true, GALLERY);

            expect(image().src).toBe(GALLERY[2]!.src);
            expect(activeThumb()).toBe(2);

            await render(GALLERY[0]!.src, true, [GALLERY[0]!, GALLERY[1]!]);
            expect(image().src).toBe(GALLERY[0]!.src);
            expect(activeThumb()).toBe(0);
        });

        it('steps with the arrow keys and consumes them', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);

            expect(pressKey('ArrowRight').defaultPrevented).toBe(true);
            expect(image().src).toBe(GALLERY[1]!.src);

            pressKey('ArrowDown');
            expect(image().src).toBe(GALLERY[2]!.src);

            pressKey('ArrowLeft');
            pressKey('ArrowUp');
            expect(image().src).toBe(GALLERY[0]!.src);
        });

        it('wraps around past either end', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);

            pressKey('ArrowLeft');
            expect(image().src).toBe(GALLERY[2]!.src);

            pressKey('ArrowRight');
            expect(image().src).toBe(GALLERY[0]!.src);
        });

        it('loads each image it steps to', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);
            fire('load');

            pressKey('ArrowRight');

            expect(stage().dataset.status).toBe('loading');
            expect(activeThumb()).toBe(1);
        });

        it('shows the description of the image on show, and none for one without', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);
            expect(document.body.textContent).not.toContain('About b');

            pressKey('ArrowRight');
            expect(document.body.textContent).toContain('About b');

            pressKey('ArrowRight');
            expect(document.body.textContent).not.toContain('About b');
        });

        it('lets keys with a modifier pass', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);

            expect(pressKey('ArrowRight', { shiftKey: true }).defaultPrevented).toBe(false);
            expect(image().src).toBe(GALLERY[0]!.src);
        });

        it('starts again from the opened image after it closes', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);
            pressKey('ArrowRight');
            await render(GALLERY[0]!.src, false, GALLERY);
            await closeAll();
            await render(GALLERY[0]!.src, true, GALLERY);

            expect(image().src).toBe(GALLERY[0]!.src);
        });

        it('stops listening to keys once closed', async () => {
            await render(GALLERY[0]!.src, true, GALLERY);
            await render(GALLERY[0]!.src, false, GALLERY);
            await closeAll();

            expect(pressKey('ArrowRight').defaultPrevented).toBe(false);
        });
    });

    describe('with one image', () => {
        it('has no thumbnails and leaves the arrow keys alone', async () => {
            await render('https://cdn.test/a.png');

            expect(thumbs()).toHaveLength(0);
            expect(pressKey('ArrowRight').defaultPrevented).toBe(false);
        });

        it('shows its description', async () => {
            act(() => {
                root.render(
                    <Lightbox src="https://cdn.test/a.png" alt="Preview" description="Why it matters" isOpen />
                );
            });
            await nextFrame();

            expect(document.body.textContent).toContain('Why it matters');
        });

        it('ignores a gallery that does not hold the opened image', async () => {
            await render('https://cdn.test/elsewhere.png', true, GALLERY);

            expect(image().src).toBe('https://cdn.test/elsewhere.png');
            expect(thumbs()).toHaveLength(0);
        });
    });

    describe('with an image larger than the screen', () => {
        const overlay = () => stage().closest<HTMLElement>('[data-modal-overlay]')!;
        const zoom = () => document.body.querySelector<HTMLButtonElement>('[data-slot="lightbox-zoom"]')!;

        async function renderSized(
            [naturalWidth, naturalHeight]: [number, number],
            clientWidth: number,
            gallery?: LightboxImage[]
        ) {
            vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
            vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(naturalWidth);
            vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(naturalHeight);
            vi.spyOn(HTMLImageElement.prototype, 'clientWidth', 'get').mockReturnValue(clientWidth);

            await render(GALLERY[0]!.src, true, gallery);
        }

        it('shows a phone screenshot whole and lets a whole page scroll', async () => {
            await renderSized([780, 1688], 374);
            expect(stage().hasAttribute('data-long')).toBe(false);

            await render(GALLERY[0]!.src, false);
            await closeAll();
            await renderSized([1000, 9000], 1000);
            expect(stage().hasAttribute('data-long')).toBe(true);
        });

        it('switches a scaled down image between its own size and the fitted one', async () => {
            await renderSized([780, 1688], 374);

            act(() => zoom().click());
            expect(stage().hasAttribute('data-zoomed')).toBe(true);

            act(() => zoom().click());
            expect(stage().hasAttribute('data-zoomed')).toBe(false);
        });

        it('scales the image continuously with two fingers and returns it to the fitted size', async () => {
            vi.spyOn(HTMLImageElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 200));
            await renderSized([800, 400], 400);

            await touch('touchstart', [
                [100, 100],
                [200, 100],
            ]);
            const move = await touch('touchmove', [
                [75, 100],
                [225, 100],
            ]);
            await nextFrame();
            expect({ width: image().style.width, browserGestureCancelled: move.defaultPrevented }).toEqual({
                width: '600px',
                browserGestureCancelled: true,
            });

            await touch('touchmove', [
                [110, 100],
                [190, 100],
            ]);
            await nextFrame();
            await touch('touchend', []);
            expect(image().style.width).toBe('');
        });

        it('does not zoom an image already at its own size', async () => {
            await renderSized([780, 600], 780);

            act(() => zoom().click());
            expect(zoom().getAttribute('aria-disabled')).toBe('true');
            expect(stage().hasAttribute('data-zoomed')).toBe(false);
        });

        it('fits the next image after a zoomed one', async () => {
            await renderSized([780, 1688], 374, GALLERY);

            act(() => zoom().click());
            pressKey('ArrowRight');

            expect(image().src).toBe(GALLERY[1]!.src);
            expect(stage().hasAttribute('data-zoomed')).toBe(false);
        });

        it('scrolls with up and down instead of stepping, and still steps with left and right', async () => {
            await renderSized([1000, 9000], 1000, GALLERY);
            vi.spyOn(overlay(), 'scrollHeight', 'get').mockReturnValue(9000);
            vi.spyOn(overlay(), 'clientHeight', 'get').mockReturnValue(900);
            const scrollBy = vi.spyOn(overlay(), 'scrollBy').mockImplementation(() => undefined);

            expect(pressKey('ArrowDown').defaultPrevented).toBe(true);
            expect(scrollBy).toHaveBeenCalledWith({ top: 80 });
            expect(image().src).toBe(GALLERY[0]!.src);

            pressKey('ArrowRight');
            expect(image().src).toBe(GALLERY[1]!.src);
        });
    });

    describe('with a finger', () => {
        const overlay = () => stage().closest<HTMLElement>('[data-modal-overlay]')!;
        const pullOf = () => overlay().style.getPropertyValue('--lightbox-pull');

        async function pull(...points: [number, number][]) {
            await touch('touchstart', [[100, 100]]);
            for (const point of points) await touch('touchmove', [point]);
        }

        async function renderOpen() {
            const onOpenChange = vi.fn();

            act(() => root.render(<Lightbox src={GALLERY[0]!.src} alt="Preview" isOpen onOpenChange={onOpenChange} />));
            await nextFrame();
            fire('load');

            return onOpenChange;
        }

        it('follows a pull down over the image and closes when it is long enough', async () => {
            const onOpenChange = await renderOpen();

            await pull([102, 110], [102, 190]);
            expect(pullOf()).toBe('80px');

            await touch('touchend', []);
            await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
        });

        it('goes back after a short pull, or one that was taken back', async () => {
            const onOpenChange = await renderOpen();

            await pull([100, 110], [100, 140]);
            await touch('touchend', []);
            await pull([100, 110], [100, 200], [100, 120]);
            await touch('touchend', []);

            expect(pullOf()).toBe('');
            expect(Modal.opened.every(modal => !modal.isClosing)).toBe(true);
            expect(onOpenChange).not.toHaveBeenCalled();
        });

        it('leaves alone a sideways or upward move, a second finger and a scrolled image', async () => {
            await renderOpen();

            await pull([180, 120], [180, 300]);
            expect(pullOf()).toBe('');

            await pull([100, 60], [100, 300]);
            expect(pullOf()).toBe('');

            await pull([100, 110], [100, 160]);
            await touch('touchstart', [
                [100, 160],
                [200, 160],
            ]);
            expect(pullOf()).toBe('');

            await touch('touchend', []);
            overlay().scrollTop = 40;
            await pull([100, 110], [100, 200]);
            expect(pullOf()).toBe('');
        });
    });

    describe('on a phone', () => {
        const drawer = () => stage().closest<HTMLElement>('[data-modal-window]')!;
        const scroller = () => stage().closest<HTMLElement>('[data-slot="lightbox-scroller"]')!;
        const drag = () => drawer().style.getPropertyValue('--drawer-drag');

        beforeEach(() => {
            const original = window.matchMedia.bind(window);

            vi.spyOn(window, 'matchMedia').mockImplementation(query =>
                query === COMPACT_SCREEN_QUERY
                    ? ({
                          matches: true,
                          media: query,
                          addEventListener: () => undefined,
                          removeEventListener: () => undefined,
                      } as unknown as MediaQueryList)
                    : original(query)
            );
        });

        it('is a drawer that follows a pull over the image and closes', async () => {
            const onOpenChange = vi.fn();

            act(() => root.render(<Lightbox src={GALLERY[0]!.src} alt="Preview" isOpen onOpenChange={onOpenChange} />));
            await nextFrame();
            fire('load');
            expect(drawer().hasAttribute('data-modal-drawer')).toBe(true);

            await touch('touchstart', [[100, 100]]);
            await touch('touchmove', [[100, 110]]);
            await touch('touchmove', [[100, 140]]);
            expect(drag()).toBe('30px');
            await touch('touchend', []);
            expect(drag()).toBe('');
            expect(onOpenChange).not.toHaveBeenCalled();

            await touch('touchstart', [[100, 100]]);
            await touch('touchmove', [[100, 110]]);
            await touch('touchmove', [[100, 190]]);
            await touch('touchend', []);
            await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
        });

        it('scrolls the image in its own place', async () => {
            await render(GALLERY[0]!.src);
            fire('load');
            vi.spyOn(scroller(), 'scrollHeight', 'get').mockReturnValue(9000);
            vi.spyOn(scroller(), 'clientHeight', 'get').mockReturnValue(600);
            const scrollBy = vi.spyOn(scroller(), 'scrollBy').mockImplementation(() => undefined);

            pressKey('ArrowDown');
            expect(scrollBy).toHaveBeenCalledWith({ top: 80 });

            scroller().scrollTop = 40;
            await touch('touchstart', [[100, 100]]);
            await touch('touchmove', [[100, 110]]);
            await touch('touchmove', [[100, 200]]);
            expect(drag()).toBe('');
        });
    });

    it('shows the title under the image and offers a close button', async () => {
        act(() => {
            root.render(<Lightbox src="https://cdn.test/a.png" alt="Preview" label="Heritage print shop" isOpen />);
        });
        await nextFrame();

        expect(document.body.textContent).toContain('Heritage print shop');
        expect(document.body.querySelector('[data-modal-close]')).not.toBeNull();
    });

    describe('with LightboxHost', () => {
        it('keeps an open preview alive when its trigger unmounts and reports active URLs until closed', async () => {
            const onOpenImagesChange = vi.fn();

            act(() => {
                root.render(
                    <LightboxHost onOpenImagesChange={onOpenImagesChange}>
                        <Lightbox src={GALLERY[0]!.src} alt={GALLERY[0]!.alt} gallery={GALLERY}>
                            {open => (
                                <button type="button" onClick={open}>
                                    Open image
                                </button>
                            )}
                        </Lightbox>
                    </LightboxHost>
                );
            });

            expect(onOpenImagesChange).toHaveBeenLastCalledWith([]);

            act(() => {
                host.querySelector<HTMLButtonElement>('button')?.click();
            });
            await nextFrame();

            expect(image().src).toBe(GALLERY[0]!.src);
            expect(onOpenImagesChange).toHaveBeenLastCalledWith(GALLERY.map(entry => entry.src));

            // Unmounting the trigger row (e.g. a stream collapsing tool calls) must not close the preview.
            act(() => {
                root.render(<LightboxHost onOpenImagesChange={onOpenImagesChange}>{null}</LightboxHost>);
            });
            await nextFrame();

            expect(image().src).toBe(GALLERY[0]!.src);
            expect(Modal.opened).toHaveLength(1);

            await closeAll();

            expect(onOpenImagesChange).toHaveBeenLastCalledWith([]);
        });
    });

    describe('with lazy gallery items', () => {
        it('steps by id, notifies onSelect, shows spinner until src arrives, and displays error state', async () => {
            const onSelect = vi.fn();
            const lazy: LightboxImage[] = [
                { id: 'img-1', src: 'https://cdn.test/1.png', alt: 'First' },
                { id: 'img-2', alt: 'Second' },
                { id: 'img-3', alt: 'Third', error: "Couldn't load image" },
            ];

            act(() => {
                root.render(
                    <Lightbox
                        id="img-1"
                        src="https://cdn.test/1.png"
                        alt="First"
                        isOpen
                        gallery={lazy}
                        onSelect={onSelect}
                    />
                );
            });
            await nextFrame();

            expect(onSelect).toHaveBeenCalledWith(lazy[0], 0);

            pressKey('ArrowRight');
            expect(onSelect).toHaveBeenCalledWith(lazy[1], 1);
            expect(stage().dataset.status).toBe('loading');
            expect(spinner()).not.toBeNull();

            // Updating src for the active id renders the image without losing selection.
            const updated: LightboxImage[] = [
                lazy[0]!,
                { id: 'img-2', src: 'https://cdn.test/2.png', alt: 'Second' },
                lazy[2]!,
            ];
            act(() => {
                root.render(
                    <Lightbox
                        id="img-1"
                        src="https://cdn.test/1.png"
                        alt="First"
                        isOpen
                        gallery={updated}
                        onSelect={onSelect}
                    />
                );
            });
            await nextFrame();
            expect(image().src).toBe('https://cdn.test/2.png');

            pressKey('ArrowRight');
            expect(stage().dataset.status).toBe('error');
            expect(stage().textContent).toContain("Couldn't load image");
        });
    });

    describe('download context menu', () => {
        it('shows no visible download button and invokes onDownload from the image context menu', async () => {
            const onDownload = vi.fn();

            act(() => {
                root.render(
                    <Lightbox id="img-1" src="https://cdn.test/1.png" alt="First" isOpen onDownload={onDownload} />
                );
            });
            await nextFrame();

            expect(document.body.querySelector('[role="menuitem"]')).toBeNull();
            expect(
                [...document.body.querySelectorAll('button')].find(button => button.textContent?.includes('Download'))
            ).toBeUndefined();

            act(() => {
                image().dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 24 })
                );
            });
            await nextFrame();

            const menuItem = document.body.querySelector<HTMLElement>('[role="menuitem"]');
            expect(menuItem?.textContent).toBe('Download');

            act(() => {
                menuItem!.click();
            });
            await nextFrame();

            expect(onDownload).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'img-1', src: 'https://cdn.test/1.png', alt: 'First' })
            );
        });

        it('does not step the gallery with arrow keys while the context menu is open', async () => {
            const onDownload = vi.fn();

            act(() => {
                root.render(
                    <Lightbox
                        src={GALLERY[0]!.src}
                        alt={GALLERY[0]!.alt}
                        isOpen
                        gallery={GALLERY}
                        onDownload={onDownload}
                    />
                );
            });
            await nextFrame();

            act(() => {
                image().dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 24 })
                );
            });
            await nextFrame();

            expect(document.body.querySelector('[role="menuitem"]')?.textContent).toBe('Download');
            pressKey('ArrowDown');
            pressKey('ArrowRight');
            expect(image().src).toBe(GALLERY[0]!.src);
            expect(document.body.querySelector('[role="menuitem"]')?.textContent).toBe('Download');
        });

        it('does not open a context menu when onDownload is omitted', async () => {
            await render('https://cdn.test/1.png');

            act(() => {
                image().dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 24 })
                );
            });
            await nextFrame();

            expect(document.body.querySelector('[role="menuitem"]')).toBeNull();
        });
    });
});
