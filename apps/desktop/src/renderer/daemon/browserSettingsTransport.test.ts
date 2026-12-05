import { expect, it } from 'vitest';

import { HttpTransport } from './httpTransport';

const revision = '00000000-0000-4000-8000-000000000001';

it('reads and writes browser settings through the authenticated daemon route', async () => {
    const calls: Array<{ url: string; method: string; authorization: string | null; body?: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        calls.push({
            url: String(input),
            method: init.method ?? 'GET',
            authorization: new Headers(init.headers).get('authorization'),
            ...(typeof init.body === 'string' && { body: JSON.parse(init.body) }),
        });
        return Response.json({ siteAccess: calls.length === 1 ? 'ask' : 'allow', revision });
    }) as typeof fetch;
    const transport = new HttpTransport({ url: 'http://127.0.0.1:4310', token: 'fixture', fetch: fetchImpl });
    expect(await transport.getBrowserSettings()).toEqual({ siteAccess: 'ask', revision });
    expect(await transport.setBrowserSiteAccess('allow', revision)).toEqual({ siteAccess: 'allow', revision });
    expect(calls).toEqual([
        { url: 'http://127.0.0.1:4310/v1/browser-settings', method: 'GET', authorization: 'Bearer fixture' },
        {
            url: 'http://127.0.0.1:4310/v1/browser-settings',
            method: 'POST',
            authorization: 'Bearer fixture',
            body: { siteAccess: 'allow', revision },
        },
    ]);
});

it('rejects responses without a valid revision so an older daemon cannot bypass ordering', async () => {
    const fetchImpl = (async () => Response.json({ siteAccess: 'ask' })) as typeof fetch;
    const transport = new HttpTransport({ url: 'http://127.0.0.1:4310', token: 'fixture', fetch: fetchImpl });
    await expect(transport.getBrowserSettings()).rejects.toThrow('Browser settings could not be read');
    await expect(transport.setBrowserSiteAccess('allow', revision)).rejects.toThrow(
        'Browser settings could not be read'
    );
});
