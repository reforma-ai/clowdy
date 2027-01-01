import { describe, expect, test, vi } from 'vitest';

import { PREFERRED_BROWSER_TARGET } from '../shared/browser';
import {
    hasLaunchSwitches,
    isCliDaemonLaunch,
    lockNavigation,
    permissionAllowed,
    restrictPermissions,
    routeAppLink,
    windowOptions,
} from './security';

test('keeps the desktop window at or above the 768px desktop shell minimum', () => {
    expect(windowOptions('/preload.cjs', 'darwin')).toMatchObject({ minWidth: 768, minHeight: 600 });
});

test.each([
    ['_blank', true, false],
    [PREFERRED_BROWSER_TARGET, true, true],
    [PREFERRED_BROWSER_TARGET, false, false],
    [undefined, true, false],
])('routes app links with target %s and preference %s', (target, preference, internal) => {
    const inPanel = vi.fn();
    const inSystem = vi.fn();
    routeAppLink('https://example.com/', target, preference, inPanel, inSystem);
    expect(internal ? inPanel : inSystem).toHaveBeenCalledExactlyOnceWith('https://example.com/');
    expect(internal ? inSystem : inPanel).not.toHaveBeenCalled();
});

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

    test('only permits an exact standalone request for a windowless start', () => {
        const flag = '--start-cli-daemon';
        expect(isCliDaemonLaunch([flag], 'darwin')).toBe(true);
        expect(isCliDaemonLaunch([flag], 'win32')).toBe(true);
        expect(isCliDaemonLaunch([flag], 'linux')).toBe(false);
        expect(isCliDaemonLaunch([flag, '--remote-debugging-port=9222'], 'darwin')).toBe(false);
        expect(isCliDaemonLaunch([flag, '/user-data-dir=x'], 'win32')).toBe(false);
        expect(hasLaunchSwitches([flag], 'win32')).toBe(true);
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

test('routes a validated preferred-browser link to the panel', () => {
    let handler: ((details: { url: string; frameName: string }) => unknown) | undefined;
    const inPanel = vi.fn();
    const inSystem = vi.fn();
    lockNavigation(
        {
            on: vi.fn(),
            setWindowOpenHandler: (value: typeof handler) => {
                handler = value;
            },
        } as never,
        'app://clowdy',
        (url, target) => routeAppLink(url, target, true, inPanel, inSystem)
    );
    handler?.({ url: 'https://user:password@example.com/', frameName: PREFERRED_BROWSER_TARGET });
    handler?.({ url: 'https://example.com/', frameName: PREFERRED_BROWSER_TARGET });
    expect(inPanel).toHaveBeenCalledExactlyOnceWith('https://example.com/');
    expect(inSystem).not.toHaveBeenCalled();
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

describe('permissions', () => {
    const origin = 'app://clowdy';
    const page = 'app://clowdy/index.html';

    test('grants the microphone only for audio, to the app top frame', () => {
        expect(permissionAllowed('media', true, page, origin, ['audio'])).toBe(true);
        expect(permissionAllowed('media', true, page, origin, ['audio', 'video'])).toBe(false);
        expect(permissionAllowed('media', true, page, origin, ['video'])).toBe(false);
        expect(permissionAllowed('media', true, page, origin, [])).toBe(false);
        expect(permissionAllowed('media', true, page, origin)).toBe(false);
        expect(permissionAllowed('media', false, page, origin, ['audio'])).toBe(false);
        expect(permissionAllowed('media', true, 'https://example.com/', origin, ['audio'])).toBe(false);
        expect(permissionAllowed('media', true, undefined, origin, ['audio'])).toBe(false);
    });

    test('keeps clipboard writes and refuses the rest', () => {
        expect(permissionAllowed('clipboard-sanitized-write', true, page, origin)).toBe(true);
        expect(permissionAllowed('clipboard-sanitized-write', false, page, origin)).toBe(false);
        expect(permissionAllowed('display-capture', true, page, origin, ['audio'])).toBe(false);
        expect(permissionAllowed('geolocation', true, page, origin)).toBe(false);
        expect(permissionAllowed('notifications', true, page, origin)).toBe(false);
    });

    test('the session handlers pass the media types through', () => {
        const handlers: {
            request?: (...args: unknown[]) => void;
            check?: (...args: unknown[]) => boolean;
            device?: () => boolean;
        } = {};

        restrictPermissions(
            {
                setPermissionRequestHandler: handler => void (handlers.request = handler as never),
                setPermissionCheckHandler: handler => void (handlers.check = handler as never),
                setDevicePermissionHandler: handler => void (handlers.device = handler as never),
            },
            origin
        );

        const answer = vi.fn();

        handlers.request!({}, 'media', answer, { isMainFrame: true, requestingUrl: page, mediaTypes: ['audio'] });
        handlers.request!({}, 'media', answer, {
            isMainFrame: true,
            requestingUrl: page,
            mediaTypes: ['audio', 'video'],
        });
        handlers.request!({}, 'media', answer, { isMainFrame: false, requestingUrl: page, mediaTypes: ['audio'] });
        expect(answer.mock.calls).toEqual([[true], [false], [false]]);

        expect(
            handlers.check!({}, 'media', origin, { isMainFrame: true, requestingUrl: page, mediaType: 'audio' })
        ).toBe(true);
        expect(
            handlers.check!({}, 'media', origin, { isMainFrame: true, requestingUrl: page, mediaType: 'video' })
        ).toBe(false);
        expect(handlers.check!({}, 'media', origin, { isMainFrame: true, requestingUrl: page })).toBe(false);
        expect(handlers.device!()).toBe(false);
    });
});
