import { findDevice, isViewportRatio, isViewportSize } from '../../shared/browserDevices';
import { browserUserUrl } from './browserAddressPolicy';

import type { BrowserCommand } from '../../shared/browser';
import type { BrowserViewport } from '../../shared/browserDevices';

/** The longest text a find bar sends: what a person types or pastes into a field, with room to spare. */
const MAX_FIND_TEXT = 1024;

/** A viewport that is a size of whole pixels in range, a kind and a ratio, and (when it names one) a device of the list. Null when it is none of these. */
function parseViewport(value: unknown): BrowserViewport | null {
    if (!value || typeof value !== 'object') return null;
    const { width, height, mobile, deviceScaleFactor, device } = value as Record<string, unknown>;
    if (
        !isViewportSize(width) ||
        !isViewportSize(height) ||
        typeof mobile !== 'boolean' ||
        !isViewportRatio(deviceScaleFactor) ||
        (device !== undefined && (typeof device !== 'string' || !findDevice(device)))
    )
        return null;
    return { width, height, mobile, deviceScaleFactor, ...(device !== undefined && { device: device as string }) };
}

/** Validate the renderer's commands before they reach native views. */
export function parseBrowserCommand(value: unknown, width: number, height: number): BrowserCommand {
    if (!value || typeof value !== 'object') throw new Error('Invalid browser command');
    const input = value as Record<string, unknown>;
    switch (input.type) {
        case 'state':
        case 'back':
        case 'forward':
        case 'reload':
        case 'stop':
            return { type: input.type };
        case 'new':
            if (input.url === undefined) return { type: 'new' };
            if (typeof input.url === 'string' && input.url.length <= 8192 && browserUserUrl(input.url))
                return { type: 'new', url: input.url };
            break;
        case 'revealOrOpen':
            if (
                typeof input.space === 'string' &&
                input.space.length > 0 &&
                input.space.length <= 128 &&
                typeof input.url === 'string' &&
                input.url.length <= 8192 &&
                browserUserUrl(input.url) &&
                (input.id === undefined || (typeof input.id === 'string' && /^[\w-]{1,200}$/.test(input.id)))
            )
                return {
                    type: 'revealOrOpen',
                    space: input.space,
                    url: input.url,
                    ...(input.id !== undefined && { id: input.id as string }),
                };
            break;
        case 'navigate':
            if (typeof input.url === 'string' && input.url.length <= 8192 && browserUserUrl(input.url))
                return { type: 'navigate', url: input.url };
            break;
        case 'select':
        case 'close':
        case 'openExternal':
        case 'agentRetry':
        case 'agentClose':
            if (typeof input.id === 'string' && input.id.length <= 128) return { type: input.type, id: input.id };
            break;
        case 'agentPause':
        case 'agentResume':
        case 'agentDone':
            return { type: input.type };
        case 'openFind':
        case 'stopFind':
        case 'print':
            return { type: input.type };
        case 'zoom':
            if (input.step === 'in' || input.step === 'out' || input.step === 'reset')
                return { type: 'zoom', step: input.step };
            break;
        case 'viewport': {
            if (input.viewport === null) return { type: 'viewport', viewport: null };
            const viewport = parseViewport(input.viewport);
            if (viewport) return { type: 'viewport', viewport };
            break;
        }
        case 'find':
            if (
                typeof input.text === 'string' &&
                input.text.length <= MAX_FIND_TEXT &&
                (input.forward === undefined || typeof input.forward === 'boolean') &&
                (input.findNext === undefined || typeof input.findNext === 'boolean')
            )
                return {
                    type: 'find',
                    text: input.text,
                    forward: input.forward !== false,
                    findNext: input.findNext === true,
                };
            break;
        case 'reopen':
            if (typeof input.space === 'string' && input.space.length > 0 && input.space.length <= 128)
                return { type: 'reopen', space: input.space };
            break;
        case 'space':
            if (input.space === null) return { type: 'space', space: null };
            if (typeof input.space === 'string' && input.space.length > 0 && input.space.length <= 128)
                return { type: 'space', space: input.space };
            break;
        case 'previewBounds':
        case 'bounds': {
            const previewOnly = input.type === 'previewBounds';
            if (previewOnly && input.bounds === null) return { type: 'previewBounds', bounds: null };
            if (
                previewOnly &&
                (typeof input.tabId !== 'string' ||
                    !/^[\w-]{1,128}$/.test(input.tabId) ||
                    (input.fillWidth !== undefined && input.fillWidth !== true) ||
                    (input.whenUnselected !== undefined && input.whenUnselected !== true))
            )
                break;
            // Only a page that is on screen can be a preview; anything but `true` is not a flag.
            if (input.preview !== undefined && (input.preview !== true || input.bounds === null)) break;
            if (
                input.previewFillWidth !== undefined &&
                (input.previewFillWidth !== true || input.preview !== true || input.bounds === null)
            )
                break;
            if (
                input.previewTabId !== undefined &&
                (input.preview !== true ||
                    input.bounds === null ||
                    typeof input.previewTabId !== 'string' ||
                    !/^[\w-]{1,128}$/.test(input.previewTabId))
            )
                break;
            if (input.bounds === null) return { type: 'bounds', bounds: null };
            if (!input.bounds || typeof input.bounds !== 'object') break;
            const bounds = input.bounds as Record<string, unknown>;
            const { x, y, width: w, height: h } = bounds;
            if (
                [x, y, w, h].every(n => typeof n === 'number' && Number.isSafeInteger(n)) &&
                (x as number) >= 0 &&
                (y as number) >= 0 &&
                (w as number) > 0 &&
                (h as number) > 0 &&
                (x as number) + (w as number) <= width &&
                (y as number) + (h as number) <= height
            ) {
                const area = { x: x as number, y: y as number, width: w as number, height: h as number };
                if (previewOnly)
                    return {
                        type: 'previewBounds',
                        bounds: area,
                        tabId: input.tabId as string,
                        ...(input.fillWidth === true && { fillWidth: true as const }),
                        ...(input.whenUnselected === true && { whenUnselected: true as const }),
                    };
                return {
                    type: 'bounds',
                    bounds: area,
                    ...(input.preview === true && { preview: true as const }),
                    ...(input.previewFillWidth === true && { previewFillWidth: true as const }),
                    ...(typeof input.previewTabId === 'string' && { previewTabId: input.previewTabId }),
                };
            }
            break;
        }
    }
    throw new Error('Invalid browser command');
}
