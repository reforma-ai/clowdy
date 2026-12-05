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
