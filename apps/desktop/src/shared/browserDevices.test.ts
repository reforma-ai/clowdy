import { BROWSER_VIEWPORT_LIMITS } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    BROWSER_DEVICE_GROUPS,
    BROWSER_DEVICES,
    clampViewportSize,
    customViewport,
    deviceClassOf,
    deviceOf,
    deviceViewport,
    findDevice,
    fitViewport,
    isViewportRatio,
    isViewportSize,
    MAX_VIEWPORT_RATIO,
    MAX_VIEWPORT_SIZE,
    MIN_VIEWPORT_RATIO,
    MIN_VIEWPORT_SIZE,
    rotateViewport,
} from './browserDevices';

describe('the device list', () => {
    it('has the groups and the devices the picker shows, with their sizes and ratios', () => {
        expect(BROWSER_DEVICE_GROUPS.map(group => group.title)).toEqual(['Phones', 'Tablets', 'Laptops and desktops']);
        expect(
            BROWSER_DEVICES.map(device => `${device.name} ${device.width}x${device.height}@${device.ratio}`)
        ).toEqual([
            'iPhone SE 375x667@2',
            'iPhone 15 Pro 393x852@3',
            'iPhone 15 Pro Max 430x932@3',
            'Pixel 8 412x915@2.625',
            'Samsung Galaxy S24 Ultra 412x915@3.5',
            'iPad Mini 768x1024@2',
            'iPad Air 820x1180@2',
            'Surface Pro 7 912x1368@2',
            'Laptop 1280x800@2',
            'Laptop L 1440x900@2',
            'Desktop 1920x1080@1',
            '4K 3840x2160@1',
        ]);
    });

    it('makes phones and tablets mobile and laptops and desktops not', () => {
        for (const group of BROWSER_DEVICE_GROUPS)
            for (const device of group.devices) expect(device.mobile).toBe(group.id !== 'desktops');
    });

    it('keeps every device within the sizes a viewport may have, with an id of its own', () => {
        expect(new Set(BROWSER_DEVICES.map(device => device.id)).size).toBe(BROWSER_DEVICES.length);
        for (const device of BROWSER_DEVICES) {
            expect(isViewportSize(device.width) && isViewportSize(device.height)).toBe(true);
            expect(isViewportRatio(device.ratio)).toBe(true);
        }
    });
});

describe('sizes', () => {
    it('clamps to whole pixels between 200 and 3840', () => {
        expect(
            [0, 199, 200, 392.4, 392.6, 3840, 4000, -5, Number.NaN, Number.POSITIVE_INFINITY].map(clampViewportSize)
        ).toEqual([200, 200, 200, 392, 393, 3840, 3840, 200, 200, 200]);
    });

    it('accepts a size or a ratio only inside its range', () => {
        expect([199, 200, 3840, 3841, 400.5, '400', undefined].map(isViewportSize)).toEqual([
            false,
            true,
            true,
            false,
            false,
            false,
            false,
        ]);
        expect([0.99, 1, 2.625, 4, 4.01, Number.NaN, '2'].map(isViewportRatio)).toEqual([
            false,
            true,
            true,
            true,
            false,
            false,
            false,
        ]);
    });

    it('classes a width as a phone, a tablet or a desktop', () => {
        expect([375, 767, 768, 1279, 1280, 3840].map(deviceClassOf)).toEqual([
            'phone',
            'phone',
            'tablet',
            'tablet',
            'desktop',
            'desktop',
        ]);
    });
});

describe('a viewport and its device', () => {
    const phone = deviceViewport(findDevice('iphone-15-pro')!);

    it('takes the size, the ratio and the kind of the device', () => {
        expect(phone).toEqual({
            width: 393,
            height: 852,
            mobile: true,
            deviceScaleFactor: 3,
            device: 'iphone-15-pro',
        });
        expect(deviceViewport(findDevice('laptop')!)).toMatchObject({ mobile: false, deviceScaleFactor: 2 });
    });

    it('finds its device, held upright or on its side, and none for a size that is nobody’s', () => {
        expect(deviceOf(phone)?.id).toBe('iphone-15-pro');
        expect(deviceOf(rotateViewport(phone))?.id).toBe('iphone-15-pro');
        expect(deviceOf({ width: 393, height: 853, mobile: true, deviceScaleFactor: 3 })).toBeUndefined();
        expect(deviceOf(undefined)).toBeUndefined();
        // The same size as a laptop's, with a ratio and a kind that are not: a custom size.
        expect(deviceOf({ width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 })).toBeUndefined();
        // A size an agent set that happens to be a device's is that device.
        expect(deviceOf({ width: 1920, height: 1080, mobile: false, deviceScaleFactor: 1 })?.id).toBe('desktop');
    });

    it('turns on its side with the same device, kind and ratio', () => {
        expect(rotateViewport(phone)).toEqual({ ...phone, width: 852, height: 393 });
        expect(rotateViewport(rotateViewport(phone))).toEqual(phone);
    });

    it('keeps a device’s kind for a size typed with the width unchanged, and is a plain custom size otherwise', () => {
        expect(customViewport(phone, 393, 700)).toEqual({ ...phone, height: 700 });
        expect(customViewport(phone, 400, 852)).toEqual({
            width: 400,
            height: 852,
            mobile: false,
            deviceScaleFactor: 1,
        });
        expect(customViewport(undefined, 1000, 700)).toEqual({
            width: 1000,
            height: 700,
            mobile: false,
            deviceScaleFactor: 1,
        });
        // What is typed is clamped, and the width that stays is the clamped one.
        expect(customViewport(undefined, 10, 99999)).toEqual({
            width: 200,
            height: 3840,
            mobile: false,
            deviceScaleFactor: 1,
        });
    });
});

describe('fitting a viewport into the area', () => {
    it('draws a page that fits at its size, centered', () => {
        expect(fitViewport({ width: 400, height: 600 }, { width: 800, height: 700 })).toEqual({
            x: 200,
            y: 50,
            width: 400,
            height: 600,
            scale: 1,
        });
    });

    it('scales a page that is larger down to the side that does not fit, and never up', () => {
        expect(fitViewport({ width: 1000, height: 500 }, { width: 500, height: 500 })).toEqual({
            x: 0,
            y: 125,
            width: 500,
            height: 250,
            scale: 0.5,
        });
        expect(fitViewport({ width: 400, height: 1000 }, { width: 500, height: 500 })).toEqual({
            x: 150,
            y: 0,
            width: 200,
            height: 500,
            scale: 0.5,
        });
        expect(fitViewport({ width: 200, height: 200 }, { width: 5000, height: 5000 }).scale).toBe(1);
    });

    it('never leaves the area, whatever the rounding', () => {
        for (const [width, height, areaWidth, areaHeight] of [
            [393, 852, 700, 500],
            [3840, 2160, 733, 517],
            [1280, 800, 411, 929],
        ] as const) {
            const fit = fitViewport({ width, height }, { width: areaWidth, height: areaHeight });
            expect(fit.x).toBeGreaterThanOrEqual(0);
            expect(fit.y).toBeGreaterThanOrEqual(0);
            expect(fit.x + fit.width).toBeLessThanOrEqual(areaWidth);
            expect(fit.y + fit.height).toBeLessThanOrEqual(areaHeight);
        }
    });
});

describe('limits', () => {
    // The agent's protocol and the window's picker are two copies of the same limits; they must not drift apart.
    it('are the protocol limits', () => {
        expect({
            minSize: MIN_VIEWPORT_SIZE,
            maxSize: MAX_VIEWPORT_SIZE,
            minRatio: MIN_VIEWPORT_RATIO,
            maxRatio: MAX_VIEWPORT_RATIO,
        }).toEqual(BROWSER_VIEWPORT_LIMITS);
    });
});
