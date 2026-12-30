// @vitest-environment happy-dom
import { PREVIEW_FRAME_PATH } from '@clowdy/protocol/previewFrame';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { interceptExternalLinks } from './externalLinkClicks';
import {
    dispatchNativeBack,
    getMobilePlatformHooks,
    getPreviewFramePath,
    openExternalUrl,
    registerMobilePlatformHooks,
    registerNativeBackHandler,
    triggerHaptic,
    writeClipboardText,
} from './mobileHooks';

const cleanups: Array<() => void> = [];

afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    document.body.innerHTML = '';
});

it('routes the shared helpers to the shell until it is taken away', async () => {
    const hooks = {
        openExternalUrl: vi.fn(),
        writeClipboard: vi.fn(async () => undefined),
        triggerHaptic: vi.fn(),
        previewFramePath: '/preview-frame.html',
    };
    const unregister = registerMobilePlatformHooks(hooks);
    openExternalUrl('https://example.com/');
    await writeClipboardText('text');
    triggerHaptic('light');

    expect(hooks.openExternalUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/');
    expect(hooks.writeClipboard).toHaveBeenCalledExactlyOnceWith('text');
    expect(hooks.triggerHaptic).toHaveBeenCalledExactlyOnceWith('light');
    expect(getPreviewFramePath()).toBe('/preview-frame.html');

    unregister();
    triggerHaptic('light');
    expect(hooks.triggerHaptic).toHaveBeenCalledOnce();
    expect([getMobilePlatformHooks(), getPreviewFramePath()]).toEqual([{}, PREVIEW_FRAME_PATH]);
});

it('has one handler of hardware Back, the last one set', () => {
    expect(dispatchNativeBack()).toBe(false);
    const removeFirst = registerNativeBackHandler(() => false);
    cleanups.push(registerNativeBackHandler(() => true));
    removeFirst();

    expect(dispatchNativeBack()).toBe(true);
});

describe('clicks on links', () => {
    /** Clicks the link and says whether the app kept the browser from following it. */
    const click = (html: string) => {
        document.body.innerHTML = html;
        const event = new MouseEvent('click', { bubbles: true, cancelable: true });
        document.querySelector('a')!.firstChild!.dispatchEvent(event);
        return event.defaultPrevented;
    };
    const link = (attributes: string) => `<a ${attributes}><b>Open</b></a>`;

    it('sends links to other windows out of the app', () => {
        const opener = vi.fn();
        cleanups.push(interceptExternalLinks(), registerMobilePlatformHooks({ openExternalUrl: opener }));

        expect(click(link('href="https://example.com/a" target="_blank"'))).toBe(true);
        expect(click(link('href="https://example.com/b" target="clowdy-preferred-browser"'))).toBe(true);
        expect(opener.mock.calls).toEqual([['https://example.com/a'], ['https://example.com/b']]);
    });

    it('leaves every link to the browser without an opener', () => {
        cleanups.push(interceptExternalLinks());

        expect(click(link('href="https://example.com/" target="_blank"'))).toBe(false);
    });

    it.each([
        ['a page of the app', `href="${location.origin}/settings" target="_blank"`],
        ['a download', 'href="https://example.com/f" target="_blank" download'],
        ['a script', 'href="javascript:void 0" target="_blank"'],
        // Last: happy-dom follows it, and the page is of another origin from then on.
        ['a link inside the page', 'href="https://example.com/"'],
    ])('leaves %s alone', (_name, attributes) => {
        const opener = vi.fn();
        cleanups.push(interceptExternalLinks(), registerMobilePlatformHooks({ openExternalUrl: opener }));
        click(link(attributes));

        expect(opener).not.toHaveBeenCalled();
    });
});
