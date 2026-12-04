import type { WebContents } from 'electron';

/** Hide browser views if their owning app renderer reloads or crashes. */
export function attachBrowserRendererLifecycle(contents: Pick<WebContents, 'on'>, browser: { hide: () => void }): void {
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) browser.hide();
    });
    contents.on('render-process-gone', () => browser.hide());
}
