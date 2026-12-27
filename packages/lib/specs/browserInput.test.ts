import { MAX_BROWSER_TYPED_CHARS } from '@clowdy/protocol';
import { expect, it } from 'vitest';

import { insertBrowserText, keyEvent, pressBrowserKey } from '../src/browserInput';

import type { BrowserInputHost } from '../src/browserInput';

function fixture(send?: BrowserInputHost['send']) {
    const events: Array<{ method: string; params: object }> = [];
    const failed: string[] = [];
    const host: BrowserInputHost = {
        send: (method, params) => {
            events.push({ method, params });
            return send?.(method, params) ?? Promise.resolve({});
        },
        failClosed: (_error, phase) => {
            failed.push(phase);
        },
        acknowledgementTimeoutMs: 10,
    };
    return { host, events, failed };
}
const check = () => {};

it('inserts Unicode into the admitted focused target', async () => {
    const { host, events } = fixture();
    await insertBrowserText(host, { type: 'type', ref: null, text: 'Привет 👋 café' }, check);
    expect(events).toEqual([{ method: 'Input.insertText', params: { text: 'Привет 👋 café' } }]);
});

it('accepts the existing text limit and rejects larger text before sending', async () => {
    const { host, events } = fixture();
    await insertBrowserText(host, { type: 'type', ref: null, text: 'a'.repeat(MAX_BROWSER_TYPED_CHARS) }, check);
    await expect(
        insertBrowserText(
            host,
            {
                type: 'type',
                ref: null,
                text: 'a'.repeat(MAX_BROWSER_TYPED_CHARS + 1),
            },
            check
        )
    ).rejects.toThrow();
    expect(events).toHaveLength(1);
});

it('refuses an unresolved reference without inserting into another element', async () => {
    const { host, events } = fixture();
    await expect(insertBrowserText(host, { type: 'type', ref: 1, text: 'secret' }, check)).rejects.toThrow(
        'focused target'
    );
    expect(events).toEqual([]);
});

it.each([
    ['Enter', { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' }],
    ['ctrl+shift+ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 10 }],
    ['cmd+a', { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4 }],
    ['7', { key: '7', code: 'Digit7', windowsVirtualKeyCode: 55, modifiers: 0, text: '7' }],
])('preserves the Desktop mapping for %s', (input, expected) => {
    expect(keyEvent(input)).toEqual(expected);
});

it('pairs key down and up with the existing text semantics', async () => {
    const { host, events } = fixture();
    await pressBrowserKey(host, { type: 'key', ref: null, key: 'Enter' }, check);
    expect(events).toEqual([
        {
            method: 'Input.dispatchKeyEvent',
            params: {
                type: 'keyDown',
                key: 'Enter',
                code: 'Enter',
                windowsVirtualKeyCode: 13,
                modifiers: 0,
                text: '\r',
                unmodifiedText: '\r',
            },
        },
        {
            method: 'Input.dispatchKeyEvent',
            params: {
                type: 'keyUp',
                key: 'Enter',
                code: 'Enter',
                windowsVirtualKeyCode: 13,
                modifiers: 0,
            },
        },
    ]);
});

it.each(['super+a', 'F13', 'a'.repeat(65)])('rejects unsupported key %s before sending', async key => {
    const { host, events } = fixture();
    await expect(pressBrowserKey(host, { type: 'key', ref: null, key }, check)).rejects.toThrow();
    expect(events).toEqual([]);
});

it('does not dispatch input after grant revocation', async () => {
    const { host, events } = fixture();
    const revoked = () => {
        throw new Error('revoked');
    };
    await expect(insertBrowserText(host, { type: 'type', ref: null, text: 'late' }, revoked)).rejects.toThrow(
        'revoked'
    );
    await expect(pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, revoked)).rejects.toThrow('revoked');
    expect(events).toEqual([]);
});

it('releases a pressed key despite revocation and refuses its late completion', async () => {
    let active = true;
    const { host, events, failed } = fixture(async () => {
        active = false;
    });
    await expect(
        pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, () => {
            if (!active) throw new Error('revoked');
        })
    ).rejects.toThrow('revoked');
    expect(events.map(event => (event.params as { type: string }).type)).toEqual(['keyDown', 'keyUp']);
    expect(failed).toEqual([]);
});

it('waits for release before reporting a rejected press', async () => {
    let release!: () => void;
    const { host, failed } = fixture((_method, params) =>
        (params as { type: string }).type === 'keyDown'
            ? Promise.reject(new Error('press refused'))
            : new Promise(resolve => {
                  release = () => resolve({});
              })
    );
    let settled = false;
    const pending = pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, check);
    const outcome = pending.catch(error => {
        settled = true;
        return error as Error;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    expect(await outcome).toMatchObject({ message: 'press refused' });
    expect(failed).toEqual([]);
});

it('attempts release even when the press throws synchronously', async () => {
    const { host, events } = fixture((_method, params) => {
        if ((params as { type: string }).type === 'keyDown') throw new Error('send failed');
        return Promise.resolve({});
    });
    await expect(pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, check)).rejects.toThrow('send failed');
    expect(events.map(event => (event.params as { type: string }).type)).toEqual(['keyDown', 'keyUp']);
});

it('fails closed for a failed release without waiting on a hung press', async () => {
    const { host, failed } = fixture((_method, params) =>
        (params as { type: string }).type === 'keyDown'
            ? new Promise(() => {})
            : Promise.reject(new Error('release failed'))
    );
    await expect(pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, check)).rejects.toThrow(
        'release failed'
    );
    expect(failed).toEqual(['release']);
});

it('bounds an unacknowledged release and fails closed', async () => {
    const { host, failed } = fixture((_method, params) =>
        (params as { type: string }).type === 'keyUp' ? new Promise(() => {}) : Promise.resolve({})
    );
    await expect(pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, check)).rejects.toThrow('timed out');
    expect(failed).toEqual(['release']);
});

it('bounds an unacknowledged press after release completes', async () => {
    const { host, failed } = fixture((_method, params) =>
        (params as { type: string }).type === 'keyDown' ? new Promise(() => {}) : Promise.resolve({})
    );
    await expect(pressBrowserKey(host, { type: 'key', ref: null, key: 'Tab' }, check)).rejects.toThrow('timed out');
    expect(failed).toEqual(['press']);
});

it('fails closed when insertion cannot be acknowledged', async () => {
    const { host, failed } = fixture(() => new Promise(() => {}));
    await expect(insertBrowserText(host, { type: 'type', ref: null, text: 'text' }, check)).rejects.toThrow(
        'timed out'
    );
    expect(failed).toEqual(['insert']);
});

it('rejects another action shape without dispatching input', async () => {
    const { host, events } = fixture();
    await expect(insertBrowserText(host, { type: 'key', ref: null, key: 'Enter' } as never, check)).rejects.toThrow();
    await expect(pressBrowserKey(host, { type: 'type', ref: null, text: 'text' } as never, check)).rejects.toThrow();
    expect(events).toEqual([]);
});

it('keeps the validated input immutable if the guard mutates the caller action', async () => {
    const { host, events } = fixture();
    const action = { type: 'type' as const, ref: null, text: 'approved' };
    await insertBrowserText(host, action, () => {
        action.text = 'changed';
    });
    expect(events).toEqual([{ method: 'Input.insertText', params: { text: 'approved' } }]);
});
