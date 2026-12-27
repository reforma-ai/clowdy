import { browserActionSchema } from '@clowdy/protocol';

import type { BrowserAction } from '@clowdy/protocol';

export const INPUT_ACK_TIMEOUT_MS = 2_000;

export function keyEvent(input: string): {
    key: string;
    code: string;
    windowsVirtualKeyCode: number;
    text?: string;
    modifiers: number;
} {
    const parts = input.split('+');
    const name = parts.pop() ?? '';
    const modifiers = parts.reduce((bits, part) => {
        const bitsByName: Record<string, number> = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };
        const bit = bitsByName[part.toLowerCase()];
        if (bit === undefined) throw new Error('Unsupported browser key');
        return bits | bit;
    }, 0);
    const named: Record<string, [string, number, string?]> = {
        Enter: ['Enter', 13, '\r'],
        Tab: ['Tab', 9],
        Escape: ['Escape', 27],
        Backspace: ['Backspace', 8],
        Delete: ['Delete', 46],
        ArrowLeft: ['ArrowLeft', 37],
        ArrowUp: ['ArrowUp', 38],
        ArrowRight: ['ArrowRight', 39],
        ArrowDown: ['ArrowDown', 40],
        Home: ['Home', 36],
        End: ['End', 35],
        PageUp: ['PageUp', 33],
        PageDown: ['PageDown', 34],
        Space: ['Space', 32, ' '],
        ' ': ['Space', 32, ' '],
    };
    const mapping = named[name];
    if (mapping) {
        const [code, windowsVirtualKeyCode, text] = mapping;
        return {
            key: code === 'Space' ? ' ' : name,
            code,
            windowsVirtualKeyCode,
            modifiers,
            ...(text && !(modifiers & 7) && { text }),
        };
    }
    if (/^[a-z]$/i.test(name)) {
        const upper = name.toUpperCase();
        return {
            key: name,
            code: `Key${upper}`,
            windowsVirtualKeyCode: upper.charCodeAt(0),
            modifiers,
            ...(!(modifiers & 7) && { text: name }),
        };
    }
    if (/^[0-9]$/.test(name))
        return {
            key: name,
            code: `Digit${name}`,
            windowsVirtualKeyCode: name.charCodeAt(0),
            modifiers,
            ...(!(modifiers & 7) && { text: name }),
        };
    throw new Error('Unsupported browser key');
}

export async function inputAcknowledgement<T>(
    promise: Promise<T>,
    blocked?: () => boolean,
    timeoutMs = INPUT_ACK_TIMEOUT_MS
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                const timeout = () => {
                    if (blocked?.()) timer = setTimeout(timeout, timeoutMs);
                    else reject(new Error('Browser input timed out'));
                };
                timer = setTimeout(timeout, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** The host supplies an already authorized page connection and its unsafe-input cleanup. */
export interface BrowserInputHost {
    send(method: string, params: object): Promise<unknown>;
    failClosed(error: unknown, phase: 'insert' | 'press' | 'release'): void | Promise<void>;
    acknowledgementTimeoutMs?: number;
}

/** Ref resolution and focus must finish before entering this focused-document primitive. */
export async function insertBrowserText(
    host: BrowserInputHost,
    action: Extract<BrowserAction, { type: 'type' }>,
    check: () => void
): Promise<void> {
    const parsed = browserActionSchema.parse(action);
    if (parsed.type !== 'type') throw new Error('Expected browser text input');
    if (parsed.ref !== null) throw new Error('Browser input requires a focused target');
    check();
    try {
        await inputAcknowledgement(
            host.send('Input.insertText', { text: parsed.text }),
            undefined,
            host.acknowledgementTimeoutMs
        );
    } catch (error) {
        await host.failClosed(error, 'insert');
        throw error;
    }
    check();
}

/** Always release a dispatched key, including after a rejected press or a revoked grant. */
export async function pressBrowserKey(
    host: BrowserInputHost,
    action: Extract<BrowserAction, { type: 'key' }>,
    check: () => void
): Promise<void> {
    const parsed = browserActionSchema.parse(action);
    if (parsed.type !== 'key') throw new Error('Expected browser key input');
    if (parsed.ref !== null) throw new Error('Browser input requires a focused target');
    const { text, ...key } = keyEvent(parsed.key);
    await pressBrowserInput(
        host,
        'Input.dispatchKeyEvent',
        { type: 'keyDown', ...key, ...(text && { text, unmodifiedText: text }) },
        { type: 'keyUp', ...key },
        check
    );
}

/** Releases the original press even if the action loses authorization while it is in flight. */
export async function pressBrowserInput(
    host: BrowserInputHost,
    method: 'Input.dispatchKeyEvent' | 'Input.dispatchMouseEvent',
    press: object,
    release: object,
    check: () => void
): Promise<void> {
    check();
    let pressed: Promise<unknown>;
    try {
        pressed = host.send(method, press);
    } catch (error) {
        pressed = Promise.reject(error);
    }
    const pressOutcome = pressed.then(
        () => undefined,
        error => ({ error })
    );
    let released: Promise<unknown>;
    try {
        // This is cleanup of the press, not another admitted input action.
        released = host.send(method, release);
    } catch (error) {
        released = Promise.reject(error);
    }
    try {
        await inputAcknowledgement(released, undefined, host.acknowledgementTimeoutMs);
    } catch (error) {
        await host.failClosed(error, 'release');
        throw error;
    }
    let outcome: Awaited<typeof pressOutcome>;
    try {
        outcome = await inputAcknowledgement(pressOutcome, undefined, host.acknowledgementTimeoutMs);
    } catch (error) {
        await host.failClosed(error, 'press');
        throw error;
    }
    if (outcome) throw outcome.error;
    check();
}
