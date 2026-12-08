/**
 * The sizes the browser panel can draw a page at: the picker's list, the checks both the window and the main process make, and what a size is called. Shared, so the
 * list the person picks from and the list a command is checked against are one.
 */

/** The smallest and the largest side of a viewport, in CSS pixels. A picker clamps to them; the agent's `setViewport` refuses what is outside. */
export const MIN_VIEWPORT_SIZE = 200;
export const MAX_VIEWPORT_SIZE = 3840;

/** The pixel ratios a viewport may ask for. */
export const MIN_VIEWPORT_RATIO = 1;
export const MAX_VIEWPORT_RATIO = 4;

/** Which user agent an Apple device presents; a mobile size that came from no device (or from one with no agent) is a phone or a tablet of Android. */
export type BrowserDeviceAgent = 'iphone' | 'ipad';

export interface BrowserDevice {
    id: string;
    name: string;
    /** The size the device is listed at, in CSS pixels: a phone upright, a tablet and a computer as they are used. The rotate button turns it. */
    width: number;
    height: number;
    /** The device pixel ratio the page sees. */
    ratio: number;
    /** A phone or a tablet: touch, a mobile layout and a mobile user agent. A laptop or a desktop is not. */
    mobile: boolean;
    agent?: BrowserDeviceAgent;
}

export interface BrowserDeviceGroup {
    id: 'breakpoints' | 'mobile' | 'tablet' | 'desktop';
    title: string;
    devices: readonly BrowserDevice[];
}

const phone = (id: string, name: string, width: number, height: number, ratio: number, agent: BrowserDeviceAgent) =>
    ({ id, name, width, height, ratio, mobile: true, agent }) satisfies BrowserDevice;
const screen = (id: string, name: string, width: number, height: number, ratio: number) =>
    ({ id, name, width, height, ratio, mobile: false }) satisfies BrowserDevice;

/**
 * The list of Reforma's width picker (its breakpoints and devices, by name and width), so the two apps offer the same sizes. Reforma gives a width only and lets the height
 * follow the page; a size here has both, so the heights are the devices' own where they are known and a usual proportion where they are not.
 */
export const BROWSER_DEVICE_GROUPS: readonly BrowserDeviceGroup[] = [
    {
        id: 'breakpoints',
        title: 'Breakpoints',
        devices: [
            screen('base', 'BASE', 400, 800, 1),
            screen('sm', 'SM', 640, 900, 1),
            screen('md', 'MD', 768, 1024, 1),
            screen('lg', 'LG', 1024, 768, 1),
            screen('xl', 'XL', 1280, 800, 1),
            screen('2xl', '2XL', 1536, 864, 1),
        ],
    },
    {
        id: 'mobile',
        title: 'Mobile',
        devices: [
            phone('iphone-18-pro', 'iPhone 18 Pro', 402, 874, 3, 'iphone'),
            phone('iphone-18-pro-max', 'iPhone 18 Pro Max', 440, 956, 3, 'iphone'),
        ],
    },
    {
        id: 'tablet',
        title: 'Tablet',
        devices: [
            phone('ipad-mini', 'iPad mini', 1158, 760, 2, 'ipad'),
            phone('ipad-pro-11', 'iPad Pro 11″', 1210, 845, 2, 'ipad'),
        ],
    },
    {
        id: 'desktop',
        title: 'Desktop',
        devices: [
            screen('netbook', 'Netbook 10–11″', 1280, 720, 1),
            screen('laptop', 'Laptop 11–15″', 1366, 768, 1),
            screen('macbook-pro-14', 'MacBook Pro 14″', 1512, 982, 2),
            screen('macbook-pro-16', 'MacBook Pro 16″', 1736, 1117, 2),
            screen('desktop', 'Desktop 21–24″', 1920, 1080, 1),
            screen('studio-display', 'Studio Display 27″', 2560, 1440, 2),
        ],
    },
];

export const BROWSER_DEVICES: readonly BrowserDevice[] = BROWSER_DEVICE_GROUPS.flatMap(group => group.devices);

/**
 * How the page is drawn when the person or the agent chose a size. The page keeps this size (its `innerWidth` and `innerHeight` are `width` and `height`), whatever the
 * panel's; a panel that is smaller scales the page down to fit. A tab with no viewport is Auto: the page fills the panel.
 */
export interface BrowserViewport {
    width: number;
    height: number;
    /** Touch, a mobile layout (the page's viewport tag counts) and a mobile user agent. */
    mobile: boolean;
    /** The device pixel ratio the page sees; 1 for a size that is no device's. */
    deviceScaleFactor: number;
    /** The device of the list this size came from, which picks the user agent. Absent for a custom size. */
    device?: string;
}

/** What the width is, as the toolbar's icon says it. */
export type BrowserDeviceClass = 'phone' | 'tablet' | 'desktop';

/** A phone is narrower than a tablet, and a tablet than a laptop: the same classes Reforma's width picker uses. */
export function deviceClassOf(width: number): BrowserDeviceClass {
    if (width < 768) return 'phone';
    if (width < 1280) return 'tablet';
    return 'desktop';
}

/** A number as a side of a viewport: a whole number of pixels, not under the least nor over the most. A value that is no number is the least. */
export function clampViewportSize(value: number): number {
    if (!Number.isFinite(value)) return MIN_VIEWPORT_SIZE;
    return Math.min(MAX_VIEWPORT_SIZE, Math.max(MIN_VIEWPORT_SIZE, Math.round(value)));
}

export function isViewportSize(value: unknown): value is number {
    return (
        typeof value === 'number' && Number.isInteger(value) && value >= MIN_VIEWPORT_SIZE && value <= MAX_VIEWPORT_SIZE
    );
}

export function isViewportRatio(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= MIN_VIEWPORT_RATIO &&
        value <= MAX_VIEWPORT_RATIO
    );
}

export function findDevice(id: string | undefined): BrowserDevice | undefined {
    return id === undefined ? undefined : BROWSER_DEVICES.find(device => device.id === id);
}

/** The viewport a device of the list gives. */
export function deviceViewport(device: BrowserDevice): BrowserViewport {
    return {
        width: device.width,
        height: device.height,
        mobile: device.mobile,
        deviceScaleFactor: device.ratio,
        device: device.id,
    };
}

/** The device a viewport is: the one it came from, or one that has its size (held upright or on its side), its ratio and its kind. */
export function deviceOf(viewport: BrowserViewport | undefined): BrowserDevice | undefined {
    if (!viewport) return undefined;
    const named = findDevice(viewport.device);
    const same = (device: BrowserDevice) =>
        device.mobile === viewport.mobile &&
        device.ratio === viewport.deviceScaleFactor &&
        ((device.width === viewport.width && device.height === viewport.height) ||
            (device.width === viewport.height && device.height === viewport.width));
    if (named && same(named)) return named;
    return BROWSER_DEVICES.find(same);
}

/** The same viewport turned on its side: width and height trade places, and the device it is stays. */
export function rotateViewport(viewport: BrowserViewport): BrowserViewport {
    return { ...viewport, width: viewport.height, height: viewport.width };
}

/**
 * A size typed in the picker. A size is a plain custom one (a desktop user agent, ratio 1) unless the width stayed as it was: then it is still the device the page is at
 * (a phone, say, made taller), with that device's touch and ratio.
 */
export function customViewport(current: BrowserViewport | undefined, width: number, height: number): BrowserViewport {
    const size = { width: clampViewportSize(width), height: clampViewportSize(height) };
    if (current && current.width === size.width)
        return {
            ...size,
            mobile: current.mobile,
            deviceScaleFactor: current.deviceScaleFactor,
            ...(current.device && { device: current.device }),
        };
    return { ...size, mobile: false, deviceScaleFactor: 1 };
}

/** The size as the picker and the toolbar write it: `1280 × 800`. */
export function formatViewportSize(width: number, height: number): string {
    return `${width} × ${height}`;
}

/**
 * Where a viewport sits in the panel's area, and how much smaller than itself the page is drawn. A viewport that fits is drawn at its size, centered, and a larger one is
 * scaled down to fit and never scaled up. `width` and `height` are the native view's, whole pixels that never leave the area.
 */
export interface ViewportFit {
    x: number;
    y: number;
    width: number;
    height: number;
    scale: number;
}

export function fitViewport(
    viewport: Pick<BrowserViewport, 'width' | 'height'>,
    area: { width: number; height: number }
): ViewportFit {
    const scale = Math.min(1, area.width / viewport.width, area.height / viewport.height);
    const width = Math.max(1, Math.floor(viewport.width * scale));
    const height = Math.max(1, Math.floor(viewport.height * scale));
    return {
        x: Math.floor((area.width - width) / 2),
        y: Math.floor((area.height - height) / 2),
        width,
        height,
        scale,
    };
}
