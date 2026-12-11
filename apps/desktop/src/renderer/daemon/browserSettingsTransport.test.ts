import { expect, it } from 'vitest';

import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';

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
        return Response.json({ siteAccess: calls.length === 1 ? 'ask' : 'allow', enabled: true, revision });
    }) as typeof fetch;
    const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 'fixture', fetch: fetchImpl });
    expect(await transport.getBrowserSettings()).toEqual({ siteAccess: 'ask', enabled: true, revision });
    expect(await transport.setBrowserSiteAccess('allow', revision)).toEqual({
        siteAccess: 'allow',
        enabled: true,
        revision,
    });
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
    const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 'fixture', fetch: fetchImpl });
    await expect(transport.getBrowserSettings()).rejects.toThrow('Browser settings could not be read');
    await expect(transport.setBrowserSiteAccess('allow', revision)).rejects.toThrow(
        'Browser settings could not be read'
    );
});

it('turns the built-in browser off with a write that carries only the switch and the revision', async () => {
    const calls: Array<{ method: string; body?: unknown }> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
        calls.push({
            method: init.method ?? 'GET',
            ...(typeof init.body === 'string' && { body: JSON.parse(init.body) }),
        });
        return Response.json({ siteAccess: 'ask', enabled: false, revision });
    }) as typeof fetch;
    const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 'fixture', fetch: fetchImpl });
    expect(await transport.setBrowserEnabled(false, revision)).toEqual({ siteAccess: 'ask', enabled: false, revision });
    expect(calls).toEqual([{ method: 'POST', body: { enabled: false, revision } }]);
});

it('reads a daemon from before the switch as one whose browser is on, and refuses a switch that is not a boolean', async () => {
    const answer = (body: unknown) =>
        new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 'fixture',
            fetch: (async () => Response.json(body)) as typeof fetch,
        });
    expect(await answer({ siteAccess: 'ask', revision }).getBrowserSettings()).toEqual({
        siteAccess: 'ask',
        enabled: true,
        revision,
    });
    await expect(answer({ siteAccess: 'ask', enabled: 'no', revision }).getBrowserSettings()).rejects.toThrow(
        'Browser settings could not be read'
    );
});
