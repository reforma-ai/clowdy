// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deviceViewport, findDevice } from '../../../shared/browserDevices';
import { ViewportButton, ViewportPickerContent } from './BrowserViewport';

import type { BrowserViewport } from '../../../shared/browserDevices';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const send = vi.fn();
const close = vi.fn();
const area = { width: 700, height: 500 };
const phone = deviceViewport(findDevice('iphone-15-pro')!);

const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
const option = (label: string) => options().find(element => element.textContent?.startsWith(label))!;
const field = (label: string) => document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const click = (element: Element) => act(async () => (element as HTMLElement).click());
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

/** A person typing in a field: the text lands, then the field is left or Enter is pressed. */
async function type(input: HTMLInputElement, text: string) {
    await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}
async function press(input: HTMLElement, key: string) {
    await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await frame();
    });
}

function draw(viewport?: BrowserViewport) {
    return act(async () =>
        root.render(<ViewportPickerContent viewport={viewport} area={area} send={send} close={close} />)
    );
}

beforeEach(() => {
    send.mockClear();
    close.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

describe('the size picker', () => {
    it('lists Responsive, then the phones, the tablets, and the laptops and desktops, with their sizes at the right', async () => {
        await draw();

        expect(
            [...document.body.querySelectorAll('[role="presentation"] header, header')].map(h => h.textContent)
        ).toEqual(['Phones', 'Tablets', 'Laptops and desktops']);
        expect(options().map(element => element.textContent)).toEqual([
            'Responsive700 × 500',
            'iPhone SE375 × 667',
            'iPhone 15 Pro393 × 852',
            'iPhone 15 Pro Max430 × 932',
            'Pixel 8412 × 915',
            'Samsung Galaxy S24 Ultra412 × 915',
            'iPad Mini768 × 1024',
            'iPad Air820 × 1180',
            'Surface Pro 7912 × 1368',
            'Laptop1280 × 800',
            'Laptop L1440 × 900',
            'Desktop1920 × 1080',
            '4K3840 × 2160',
        ]);
    });

    it('marks Responsive while the page follows the panel, and the device when it is one', async () => {
        await draw();
        expect(options().filter(element => element.getAttribute('aria-selected') === 'true')).toEqual([
            option('Responsive'),
        ]);

        await draw(phone);
        expect(options().filter(element => element.getAttribute('aria-selected') === 'true')).toEqual([
            option('iPhone 15 Pro393'),
        ]);
    });

    it('marks no row for a custom size, and still marks the device it is turned on its side', async () => {
        await draw({ width: 1000, height: 700, mobile: false, deviceScaleFactor: 1 });
        expect(options().some(element => element.getAttribute('aria-selected') === 'true')).toBe(false);

        await draw({ ...phone, width: 852, height: 393 });
        expect(option('iPhone 15 Pro393').getAttribute('aria-selected')).toBe('true');
    });

    it('sets the device, with its touch and ratio, and closes', async () => {
        await draw();
        await click(option('iPhone 15 Pro393'));

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 393, height: 852, mobile: true, deviceScaleFactor: 3, device: 'iphone-15-pro' },
        });
        expect(close).toHaveBeenCalled();
    });

    it('sets a laptop as a desktop page, and Responsive as no size at all', async () => {
        await draw(phone);
        await click(option('Laptop1280'));
        expect(send).toHaveBeenLastCalledWith({
            type: 'viewport',
            viewport: { width: 1280, height: 800, mobile: false, deviceScaleFactor: 2, device: 'laptop' },
        });

        await draw({ ...phone, device: undefined, width: 1000, height: 700, mobile: false, deviceScaleFactor: 1 });
        await click(option('Responsive'));
        expect(send).toHaveBeenLastCalledWith({ type: 'viewport', viewport: null });
    });

    it('shows the size the page has in its fields: the device’s, or the panel’s while the page follows it', async () => {
        await draw(phone);
        expect([field('Width').value, field('Height').value]).toEqual(['393', '852']);

        await draw();
        expect([field('Width').value, field('Height').value]).toEqual(['700', '500']);
    });

    it('applies a typed size on Enter, as a plain custom size, and closes', async () => {
        await draw(phone);
        await type(field('Width'), '1000');
        await press(field('Width'), 'Enter');

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 1000, height: 852, mobile: false, deviceScaleFactor: 1 },
        });
        expect(close).toHaveBeenCalled();
    });

    it('keeps a device’s touch and ratio when only the height is typed', async () => {
        await draw(phone);
        await type(field('Height'), '1000');
        await press(field('Height'), 'Enter');

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 393, height: 1000, mobile: true, deviceScaleFactor: 3, device: 'iphone-15-pro' },
        });
    });

    it('takes both fields on one Enter, whichever field it is pressed in', async () => {
        await draw();
        await type(field('Width'), '800');
        await type(field('Height'), '600');
        await press(field('Height'), 'Enter');

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 800, height: 600, mobile: false, deviceScaleFactor: 1 },
        });
    });

    it('holds a typed size to the least and the most the page can be drawn at', async () => {
        await draw();
        await type(field('Width'), '5000');
        await type(field('Height'), '50');
        await press(field('Height'), 'Enter');

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 3840, height: 200, mobile: false, deviceScaleFactor: 1 },
        });
    });

    it('sends nothing for the size the page already has, and closes', async () => {
        await draw();
        await press(field('Width'), 'Enter');
        expect(send).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalled();

        await draw(phone);
        await press(field('Height'), 'Enter');
        expect(send).not.toHaveBeenCalled();
    });

    it('turns a page that is a device on its side, as that device, and shows the new size', async () => {
        await draw(phone);
        await click(document.body.querySelector('button[aria-label="Rotate"]')!);

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 852, height: 393, mobile: true, deviceScaleFactor: 3, device: 'iphone-15-pro' },
        });
        expect(close).not.toHaveBeenCalled();

        // The tab's state comes back with the new size: the fields follow it.
        await draw({ ...phone, width: 852, height: 393 });
        expect([field('Width').value, field('Height').value]).toEqual(['852', '393']);
    });

    it('only trades the fields while the page follows the panel, and the size is taken on Enter', async () => {
        await draw();
        await click(document.body.querySelector('button[aria-label="Rotate"]')!);

        expect(send).not.toHaveBeenCalled();
        expect([field('Width').value, field('Height').value]).toEqual(['500', '700']);

        await press(field('Width'), 'Enter');
        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 500, height: 700, mobile: false, deviceScaleFactor: 1 },
        });
    });
});

describe('the size button', () => {
    const open = (viewport?: BrowserViewport, hasPage = true) =>
        act(async () => root.render(<ViewportButton hasPage={hasPage} viewport={viewport} area={area} send={send} />));
    const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Device size"]')!;

    it('shows the width of the panel while the page follows it, and the width of the size once there is one', async () => {
        await open();
        expect(trigger().textContent).toBe('700');
        expect(trigger().getAttribute('aria-label')).toBe('Device size, 700 pixels wide');

        await open(phone);
        expect(trigger().textContent).toBe('393');
    });

    it('draws the icon of the kind of screen the width is', async () => {
        const icon = () => trigger().querySelector('svg')?.innerHTML;
        await open({ ...phone, width: 400 });
        const small = icon();
        await open({ ...phone, width: 800 });
        const middle = icon();
        await open({ ...phone, width: 1400 });
        const large = icon();

        expect(new Set([small, middle, large]).size).toBe(3);
    });

    it('waits for a page', async () => {
        await open(undefined, false);

        expect(trigger().disabled).toBe(true);
    });

    it('opens the picker, and Escape closes it', async () => {
        await open(phone);
        await click(trigger());
        expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();

        await act(async () => {
            document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    });

    it('closes the picker when a device is chosen', async () => {
        await open();
        await click(trigger());
        await click(option('iPad Mini768'));

        expect(send).toHaveBeenCalledWith({
            type: 'viewport',
            viewport: { width: 768, height: 1024, mobile: true, deviceScaleFactor: 2, device: 'ipad-mini' },
        });
        expect(document.body.querySelector('[role="listbox"]')).toBeNull();
    });
});
