// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getTheme, initTheme, setTheme } from './theme';

function stubDarkSystem(dark: boolean) {
    vi.stubGlobal('matchMedia', () => ({ matches: dark, addEventListener: () => undefined }));
}

beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = '';
    window.desktop = undefined;
    stubDarkSystem(false);
});

describe('theme', () => {
    it('follows the system appearance by default', () => {
        stubDarkSystem(true);
        initTheme();

        expect(getTheme()).toBe('system');
        expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it('applies and remembers an explicit choice, whatever the system says', () => {
        stubDarkSystem(true);
        setTheme('light');

        expect(document.documentElement.classList.contains('dark')).toBe(false);
        expect(localStorage.getItem('clowdy:theme')).toBe('light');

        initTheme();
        expect(getTheme()).toBe('light');
        expect(document.documentElement.style.colorScheme).toBe('light');
    });

    it('tells the window, so the native material follows', () => {
        const setThemeSource = vi.fn(async () => undefined);

        window.desktop = {
            platform: 'darwin',
            material: true,
            setThemeSource,
            chooseDirectories: async () => [],
            onDaemonChange: () => () => undefined,
            ready: async () => undefined,
            getUpdateStatus: async () => ({ shell: '0.1.2', bundle: 0, ready: null, daemonWaiting: false }),
            onUpdateStatus: () => () => undefined,
            restartToUpdate: async () => undefined,
            replaceDaemon: async () => undefined,
            findInPage: async () => ({ matches: 0, activeMatchOrdinal: 0 }),
            getOpenApps: async () => ({ editors: [], terminals: [], fileManagers: [] }),
            openPath: async () => undefined,
            readClipboardFiles: async () => [],
            writeClipboardFiles: async () => undefined,
            pasteClipboardFiles: async () => undefined,
            stopFind: async () => undefined,
            onFindCommand: () => () => undefined,
        };
        setTheme('dark');

        expect(setThemeSource).toHaveBeenCalledWith('dark');
        expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it("keeps the phone's own bars at the color of the page", () => {
        document.head.innerHTML =
            '<meta name="theme-color" content="#000"><style>body { background-color: #f8f7f5 } .dark body { background-color: #242526 }</style>';
        const bars = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!;

        setTheme('light');
        expect(bars.content).toBe(getComputedStyle(document.body).backgroundColor);
        const light = bars.content;

        setTheme('dark');
        expect(bars.content).toBe(getComputedStyle(document.body).backgroundColor);
        expect(bars.content).not.toBe(light);
        document.head.innerHTML = '';
    });

    it('falls back to the system appearance when the stored value is unknown or storage throws', () => {
        localStorage.setItem('clowdy:theme', 'sepia');
        initTheme();
        expect(getTheme()).toBe('system');

        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('blocked');
        });
        expect(() => initTheme()).not.toThrow();
        vi.restoreAllMocks();
    });
});
