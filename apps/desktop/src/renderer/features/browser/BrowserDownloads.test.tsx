// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BrowserDownloads } from './BrowserDownloads';
import { browserDownloadPreference } from './browserDownloadPreference';

import type { DownloadNotice } from '../../../shared/browserDownloads';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let notify: (notice: DownloadNotice) => void;
const setDownloads = vi.fn();
const showDownload = vi.fn();
const stopListening = vi.fn();

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
    setDownloads.mockResolvedValue({ directory: '/Users/me/Downloads' });
    browserDownloadPreference.setAskWhere(false);
    browserDownloadPreference.setDirectory(null);
    Object.defineProperty(window, 'desktop', {
        configurable: true,
        value: {
            browser: {
                setDownloads,
                showDownload,
                onDownload: (listener: typeof notify) => {
                    notify = listener;
                    return stopListening;
                },
            },
        },
    });
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    delete (window as { desktop?: unknown }).desktop;
});

it('tells the main process the choice, now and when it changes, and learns the folder from the answer', async () => {
    await act(async () => root.render(<BrowserDownloads />));
    expect(setDownloads).toHaveBeenLastCalledWith({ askWhere: false, directory: null });
    expect(browserDownloadPreference.savedIn).toBe('/Users/me/Downloads');

    await act(async () => browserDownloadPreference.setDirectory('/work/files'));
    expect(setDownloads).toHaveBeenLastCalledWith({ askWhere: false, directory: '/work/files' });
    expect(setDownloads).toHaveBeenCalledTimes(2);
});

it('says a file was saved and shows it in its folder on request', async () => {
    await act(async () => root.render(<BrowserDownloads />));

    act(() => notify({ state: 'completed', id: 'download-1', name: 'report.pdf' }));

    const { message, action } = toasts.success.mock.calls[0]![0] as {
        message: string;
        action: { label: string; onPress: () => void };
    };
    expect({ message, label: action.label }).toEqual({ message: 'Downloaded report.pdf', label: 'Show in folder' });
    action.onPress();
    expect(showDownload).toHaveBeenCalledExactlyOnceWith('download-1');
});

it('says a download failed, and stops listening when it goes away', async () => {
    await act(async () => root.render(<BrowserDownloads />));

    act(() => notify({ state: 'failed', name: 'report.pdf' }));
    expect(toasts.error).toHaveBeenCalledWith({ message: 'Couldn’t download report.pdf' });

    await act(async () => root.unmount());
    expect(stopListening).toHaveBeenCalledOnce();
    root = createRoot(container);
});
