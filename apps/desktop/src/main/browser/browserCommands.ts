import { browserUserUrl } from './browserAddressPolicy';

import type { BrowserCommand } from '../../shared/browser';

/** The longest text a find bar sends: what a person types or pastes into a field, with room to spare. */
const MAX_FIND_TEXT = 1024;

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
        case 'space':
            if (input.space === null) return { type: 'space', space: null };
            if (typeof input.space === 'string' && input.space.length > 0 && input.space.length <= 128)
                return { type: 'space', space: input.space };
            break;
        case 'bounds': {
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
            )
                return {
                    type: 'bounds',
                    bounds: { x: x as number, y: y as number, width: w as number, height: h as number },
                };
            break;
        }
    }
    throw new Error('Invalid browser command');
}
