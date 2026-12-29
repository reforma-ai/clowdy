import { expect, it } from 'vitest';

import { TestHttpTransport } from './testing';

const operations = ['device-browser-tabs', 'device-browser-tab', 'hosted-browser-stream'];

it.each(
    [[], operations.slice(0, 2), operations.slice(1), operations].map(workspaceOperations => ({ workspaceOperations }))
)('advertises app tabs only with all required operations: %j', async ({ workspaceOperations }) => {
    const transport = new TestHttpTransport({ url: 'http://fixture', token: 'test', workspaceOperations });
    expect(transport.capabilities.deviceBrowserTabs).toBe(workspaceOperations.length === 3);
    transport.close();
});

it('parses both tab routes and refuses malformed lists, requests and replies', async () => {
    let body: unknown = { state: 'open', tabs: [] };
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const transport = new TestHttpTransport({
        url: 'http://fixture',
        token: 'test',
        workspaceOperations: operations,
        fetch: (async (url, init = {}) => {
            calls.push({
                method: init.method ?? 'GET',
                url: String(url),
                ...(typeof init.body === 'string' && { body: JSON.parse(init.body) }),
            });
            return Response.json(body);
        }) as typeof fetch,
    });
    expect(await transport.getDeviceBrowserTabs('prj_test')).toEqual(body);
    body = { closed: false };
    expect(await transport.deviceBrowserTab('prj_test', { action: 'close', tabId: 'one' })).toEqual(body);
    expect(calls).toEqual([
        { method: 'GET', url: 'http://fixture/v1/projects/prj_test/browser-tabs' },
        {
            method: 'POST',
            url: 'http://fixture/v1/projects/prj_test/browser-tabs',
            body: { action: 'close', tabId: 'one' },
        },
    ]);
    body = { state: 'open', tabs: [{ tabId: 'local', url: 'file:///secret' }] };
    await expect(transport.getDeviceBrowserTabs('prj_test')).rejects.toThrow();
    body = { closed: 'yes' };
    await expect(transport.deviceBrowserTab('prj_test', { action: 'close', tabId: 'one' })).rejects.toThrow();
    await expect(
        transport.deviceBrowserTab('prj_test', {
            action: 'open',
            sessionId: crypto.randomUUID(),
            url: 'file:///secret',
        })
    ).rejects.toThrow();
    expect(calls).toHaveLength(4);
    transport.close();
});
