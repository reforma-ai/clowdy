import { describe, expect, test } from 'vitest';

import { backendDataDir, daemonDataDir, isSafeRelativePath, userConfigDir } from './paths';

describe('daemonDataDir', () => {
    test('macOS keeps the daemon under Application Support', () => {
        expect(daemonDataDir({ platform: 'darwin', home: '/Users/a', env: {} })).toBe(
            '/Users/a/Library/Application Support/Clowdy/daemon'
        );
    });

    test('Windows uses Local AppData, and falls back to it under the home folder', () => {
        expect(
            daemonDataDir({
                platform: 'win32',
                home: 'C:\\Users\\a',
                env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' },
            })
        ).toBe('C:\\Users\\a\\AppData\\Local\\Clowdy\\daemon');
        expect(daemonDataDir({ platform: 'win32', home: 'C:\\Users\\a\\', env: {} })).toBe(
            'C:\\Users\\a\\AppData\\Local\\Clowdy\\daemon'
        );
    });

    test('Linux uses a lowercase folder under ~/.local/share', () => {
        expect(daemonDataDir({ platform: 'linux', home: '/home/a', env: {} })).toBe(
            '/home/a/.local/share/clowdy/daemon'
        );
    });

    test('the dev profile gets its own folder on every platform', () => {
        const env = { CLOWDY_PROFILE: 'dev' };

        expect(daemonDataDir({ platform: 'darwin', home: '/Users/a', env })).toBe(
            '/Users/a/Library/Application Support/Clowdy Dev/daemon'
        );
        expect(
            daemonDataDir({ platform: 'win32', home: 'C:\\Users\\a', env: { ...env, LOCALAPPDATA: 'D:\\Local' } })
        ).toBe('D:\\Local\\Clowdy Dev\\daemon');
        expect(daemonDataDir({ platform: 'linux', home: '/home/a', env })).toBe(
            '/home/a/.local/share/clowdy-dev/daemon'
        );
    });

    test('other profile values are ignored', () => {
        expect(daemonDataDir({ platform: 'linux', home: '/home/a', env: { CLOWDY_PROFILE: 'prod' } })).toBe(
            '/home/a/.local/share/clowdy/daemon'
        );
    });

    test('CLOWDY_DATA_DIR overrides everything, an empty one does not', () => {
        expect(
            daemonDataDir({
                platform: 'darwin',
                home: '/Users/a',
                env: { CLOWDY_DATA_DIR: '/tmp/data', CLOWDY_PROFILE: 'dev' },
            })
        ).toBe('/tmp/data');
        expect(daemonDataDir({ platform: 'linux', home: '/home/a', env: { CLOWDY_DATA_DIR: '' } })).toBe(
            '/home/a/.local/share/clowdy/daemon'
        );
    });
});

describe('backendDataDir', () => {
    test('sits beside the daemon folder by default, in dev too', () => {
        expect(backendDataDir({ platform: 'darwin', home: '/Users/a', env: {} })).toBe(
            '/Users/a/Library/Application Support/Clowdy/backend'
        );
        expect(backendDataDir({ platform: 'darwin', home: '/Users/a', env: { CLOWDY_PROFILE: 'dev' } })).toBe(
            '/Users/a/Library/Application Support/Clowdy Dev/backend'
        );
        expect(backendDataDir({ platform: 'win32', home: 'C:\\Users\\a', env: { LOCALAPPDATA: 'C:\\L' } })).toBe(
            'C:\\L\\Clowdy\\backend'
        );
        expect(backendDataDir({ platform: 'linux', home: '/home/a', env: {} })).toBe(
            '/home/a/.local/share/clowdy/backend'
        );
    });

    test('a data dir override gets a sibling, and an explicit backend dir wins', () => {
        expect(backendDataDir({ platform: 'linux', home: '/h', env: { CLOWDY_DATA_DIR: '/tmp/x/' } })).toBe(
            '/tmp/x-backend'
        );
        expect(
            backendDataDir({
                platform: 'linux',
                home: '/h',
                env: { CLOWDY_DATA_DIR: '/tmp/x', CLOWDY_BACKEND_DATA_DIR: '/tmp/b' },
            })
        ).toBe('/tmp/b');
    });
});

describe('userConfigDir', () => {
    test('uses ~/.clowdy for both prod and dev builds, including when Electron pins the default daemon data dir', () => {
        expect(userConfigDir({ platform: 'darwin', home: '/Users/a', env: {} })).toBe('/Users/a/.clowdy');
        expect(userConfigDir({ platform: 'darwin', home: '/Users/a', env: { CLOWDY_PROFILE: 'dev' } })).toBe(
            '/Users/a/.clowdy'
        );
        expect(
            userConfigDir({
                platform: 'darwin',
                home: '/Users/a',
                env: {
                    CLOWDY_PROFILE: 'dev',
                    CLOWDY_DATA_DIR: '/Users/a/Library/Application Support/Clowdy Dev/daemon',
                },
            })
        ).toBe('/Users/a/.clowdy');
        expect(
            userConfigDir({
                platform: 'darwin',
                home: '/Users/a',
                env: { CLOWDY_DATA_DIR: '/Users/a/Library/Application Support/Clowdy/daemon' },
            })
        ).toBe('/Users/a/.clowdy');
        expect(userConfigDir({ platform: 'win32', home: 'C:\\Users\\a', env: {} })).toBe('C:\\Users\\a\\.clowdy');
        expect(
            userConfigDir({
                platform: 'win32',
                home: 'C:\\Users\\a',
                env: { CLOWDY_DATA_DIR: 'C:\\Users\\a\\AppData\\Local\\Clowdy\\daemon' },
            })
        ).toBe('C:\\Users\\a\\.clowdy');
        expect(
            userConfigDir({
                platform: 'linux',
                home: '/home/a',
                env: { CLOWDY_DATA_DIR: '/home/a/.local/share/clowdy/daemon' },
            })
        ).toBe('/home/a/.clowdy');
    });

    test('isolates custom CLOWDY_DATA_DIR runs and lets CLOWDY_CONFIG_DIR override everything', () => {
        expect(
            userConfigDir({
                platform: 'darwin',
                home: '/Users/a',
                env: { CLOWDY_DATA_DIR: '/tmp/isolated' },
            })
        ).toBe('/tmp/isolated');
        expect(
            userConfigDir({
                platform: 'darwin',
                home: '/Users/a',
                env: { CLOWDY_DATA_DIR: '/tmp/isolated', CLOWDY_CONFIG_DIR: '/tmp/cfg' },
            })
        ).toBe('/tmp/cfg');
    });
});

describe('isSafeRelativePath', () => {
    test('accepts POSIX relative paths including backslashes and non-NUL control characters', () => {
        expect(isSafeRelativePath('src/app.ts')).toBe(true);
        expect(isSafeRelativePath('we\\ird.ts')).toBe(true);
        expect(isSafeRelativePath('tab\tname.ts')).toBe(true);
        expect(isSafeRelativePath('', { allowEmpty: true })).toBe(true);
    });

    test.each([
        '',
        '/etc/passwd',
        'src/',
        '../secret',
        'a/../b',
        'a/./b',
        'a//b',
        'a\0b',
        'C:/Windows/win.ini',
        'c:\\foo',
        'a'.repeat(4097),
    ])('refuses unsafe relative path %j', path => {
        expect(isSafeRelativePath(path)).toBe(false);
    });
});
