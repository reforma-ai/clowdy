import { expect, test } from 'bun:test';

import { loadHostedBrowserFavicon } from './hosted-favicon';

import type { FaviconRequest } from './hosted-favicon';

const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=';
const live = () => true;
const signal = () => new AbortController().signal;
const source =
    (value: unknown): FaviconRequest =>
    async method =>
        method === 'Page.createIsolatedWorld' ? { executionContextId: 1 } : { result: { value: { src: value } } };

test('returns only protocol-validated normalized icon data', async () => {
    expect(await loadHostedBrowserFavicon(source(png), 'frame', signal(), live)).toBe(png);
    expect(await loadHostedBrowserFavicon(source('https://page/icon.png'), 'frame', signal(), live)).toBeUndefined();
});
test('unsupported CDP requests are nonfatal', async () => {
    expect(
        await loadHostedBrowserFavicon(
            async () => {
                throw new Error('unsupported');
            },
            'frame',
            signal(),
            live
        )
    ).toBeUndefined();
});
test('navigation fence discards a completed result', async () => {
    let current = true;
    let release!: (value: Record<string, unknown>) => void;
    const request: FaviconRequest = async method =>
        method === 'Page.createIsolatedWorld'
            ? { executionContextId: 1 }
            : new Promise(resolve => {
                  release = resolve;
              });
    const result = loadHostedBrowserFavicon(request, 'frame', signal(), () => current);
    await Promise.resolve();
    current = false;
    release({ result: { value: { src: png } } });
    expect(await result).toBeUndefined();
});
test('aborting a stalled request settles without waiting for the browser', async () => {
    const abort = new AbortController();
    const result = loadHostedBrowserFavicon(() => new Promise(() => {}), 'frame', abort.signal, live);
    abort.abort();
    expect(await result).toBeUndefined();
});

test('a request deadline returns the placeholder and aborts only the optional request', async () => {
    let requestSignal!: AbortSignal;
    const result = loadHostedBrowserFavicon(
        (_method, _params, from) => {
            requestSignal = from;
            return new Promise(() => {});
        },
        'frame',
        signal(),
        live
    );
    expect(await result).toBeUndefined();
    expect(requestSignal.aborted).toBe(true);
});

test('a failed scope check is nonfatal', async () => {
    expect(
        await loadHostedBrowserFavicon(source(png), 'frame', signal(), () => {
            throw new Error('gone');
        })
    ).toBeUndefined();
});
