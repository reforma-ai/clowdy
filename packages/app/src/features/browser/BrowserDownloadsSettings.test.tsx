// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BrowserDownloadsSettings } from './BrowserDownloadsSettings';
import { browserDownloadPreference } from './browserDownloadPreference';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const chooseDirectories = vi.fn();

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    chooseDirectories.mockReset();
    browserDownloadPreference.setAskWhere(false);
    browserDownloadPreference.setDirectory(null);
    browserDownloadPreference.setSavedIn('/Users/me/Downloads');
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: { chooseDirectories, browser: { setDownloads: vi.fn() } },
    });
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    delete (window as { desktop?: unknown }).desktop;
});

const render = () => act(async () => root.render(<BrowserDownloadsSettings />));
const change = () => [...container.querySelectorAll('button')].find(item => item.textContent === 'Change')!;
const toggle = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

it('shows the folder files go to and saves into the one the person chooses', async () => {
    await render();
    expect(container.textContent).toContain('/Users/me/Downloads');

    chooseDirectories.mockResolvedValueOnce(['/work/files']);
    await act(async () => change().click());

    expect(container.textContent).toContain('/work/files');
    expect(browserDownloadPreference.preferences).toEqual({ askWhere: false, directory: '/work/files' });
    expect(JSON.parse(localStorage.getItem('clowdy:browser:downloads')!)).toEqual({
        askWhere: false,
        directory: '/work/files',
    });
});

it('keeps the folder when the person closes the picker', async () => {
    await render();
    chooseDirectories.mockResolvedValueOnce([]);

    await act(async () => change().click());

    expect(browserDownloadPreference.directory).toBeNull();
});

it('says so when the picker fails', async () => {
    await render();
    chooseDirectories.mockRejectedValueOnce(new Error('no window'));

    await act(async () => change().click());

    expect(toasts.error).toHaveBeenCalledWith({ message: 'Couldn’t choose a folder' });
});

it('turns the question on and off', async () => {
    await render();
    expect(toggle().checked).toBe(false);

    await act(async () => toggle().click());

    expect(browserDownloadPreference.askWhere).toBe(true);
    expect(toggle().checked).toBe(true);
});

it('shows nothing in a shell that cannot save downloads', async () => {
    Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: {} } });

    await render();

    expect(container.textContent).toBe('');
});
