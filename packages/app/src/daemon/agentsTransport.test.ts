import { describe, expect, it } from 'vitest';

import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';

describe('HttpTransport.getAgents', () => {
    it('asks for the agents and returns the list as it came', async () => {
        const urls: string[] = [];
        const list = [{ id: 'claude', name: 'Claude Code' }];
        const fetchImpl = (async (input: RequestInfo | URL) => {
            urls.push(String(input));

            return new Response(JSON.stringify(list), { status: 200 });
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl });

        expect(await transport.getAgents()).toEqual(list);
        expect(urls).toEqual(['http://127.0.0.1:4310/v1/agents']);
    });

    it('fails when the daemon refuses', async () => {
        const transport = new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 't',
            fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch,
        });

        await expect(transport.getAgents()).rejects.toMatchObject({ status: 500 });
    });
});

describe('HttpTransport.createSignInTerminal', () => {
    const info = { id: 'trm_1', state: 'running' };

    it("posts the size to the agent's sign-in terminal route and returns the terminal as it came", async () => {
        const calls: { url: string; init: RequestInit | undefined }[] = [];
        const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), init });

            return new Response(JSON.stringify(info), { status: 200 });
        }) as typeof fetch;
        const transport = new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 't', fetch: fetchImpl });

        expect(await transport.createSignInTerminal('my agent', { cols: 80, rows: 24 })).toEqual(info);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.url).toBe('http://127.0.0.1:4310/v1/agents/my%20agent/sign-in-terminal');
        expect(calls[0]!.init?.method).toBe('POST');
        expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ cols: 80, rows: 24 });
    });

    it("rejects with the daemon's reason", async () => {
        const transport = new TestHttpTransport({
            url: 'http://127.0.0.1:4310',
            token: 't',
            fetch: (async () =>
                new Response(JSON.stringify({ error: { code: 'invalid', message: 'Pi is not installed' } }), {
                    status: 400,
                })) as typeof fetch,
        });

        await expect(transport.createSignInTerminal('pi', { cols: 80, rows: 24 })).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining('Pi is not installed'),
        });
    });
});
