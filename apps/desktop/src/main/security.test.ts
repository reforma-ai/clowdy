import { describe, expect, test, vi } from 'vitest';

import { hasLaunchSwitches, lockNavigation } from './security';

describe('hasLaunchSwitches', () => {
    test('refuses any switch', () => {
        expect(hasLaunchSwitches(['--remote-debugging-port=9222'], 'darwin')).toBe(true);
        expect(hasLaunchSwitches(['-psn_0_1'], 'darwin')).toBe(true);
        expect(hasLaunchSwitches(['/user-data-dir=x'], 'win32')).toBe(true);
    });

    test('takes plain arguments and no arguments', () => {
        expect(hasLaunchSwitches([], 'darwin')).toBe(false);
        expect(hasLaunchSwitches(['/Users/me/project'], 'darwin')).toBe(false);
    });

    test('lets the Windows installer restart the app after an update', () => {
        expect(hasLaunchSwitches(['--updated'], 'win32')).toBe(false);
        expect(hasLaunchSwitches(['--updated', '--inspect'], 'win32')).toBe(true);
    });
});

test('external opening refuses dangerous or credential-bearing links', () => {
    let handler: ((details: { url: string }) => unknown) | undefined;
    const open = vi.fn();
    const contents = {
        on: vi.fn(),
        setWindowOpenHandler: (value: typeof handler) => {
            handler = value;
        },
    };
    lockNavigation(contents as never, 'app://clowdy', open);
    handler?.({ url: 'javascript:alert(1)' });
    handler?.({ url: 'https://user:password@example.com/' });
    expect(open).not.toHaveBeenCalled();
    handler?.({ url: 'https://example.com/pull/1' });
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.com/pull/1');
});

test('web links can open a local development server', () => {
    let handler: ((details: { url: string }) => unknown) | undefined;
    const open = vi.fn();
    lockNavigation(
        {
            on: vi.fn(),
            setWindowOpenHandler: (value: typeof handler) => {
                handler = value;
            },
        } as never,
        'app://clowdy',
        open
    );
    handler?.({ url: 'http://localhost:3000/' });
    expect(open).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/');
});
