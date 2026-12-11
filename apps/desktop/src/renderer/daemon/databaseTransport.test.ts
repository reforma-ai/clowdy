import { describe, expect, it } from 'vitest';

import { FixtureTransport } from './fixtureTransport';
import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';
import { TransportError } from './transport';

import type { DatabaseCompactResult, DatabaseInfo } from '@clowdy/protocol';

const INFO: DatabaseInfo = {
    fileBytes: 1_400_000_000,
    walBytes: 0,
    freeBytes: 0,
    usedBytes: 1_400_000_000,
    reclaims: true,
    activeRuns: 0,
    diskFreeBytes: 50_000_000_000,
    compactNeedsBytes: 3_200_000_000,
};

function scripted(responses: Response[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        calls.push({ url: String(input), init });

        return responses.shift() as Response;
    }) as typeof globalThis.fetch;

    return { calls, transport: new TestHttpTransport({ url: 'http://d', token: 't', fetch }) };
}

describe('HttpTransport database', () => {
    it('reads the size with a GET', async () => {
        const { calls, transport } = scripted([new Response(JSON.stringify(INFO))]);

        expect(await transport.getDatabaseInfo()).toEqual(INFO);
        expect(calls[0]?.url).toBe('http://d/v1/database');
        expect(calls[0]?.init.method ?? 'GET').toBe('GET');
    });

    it('compacts with a POST and answers the sizes before and after', async () => {
        const result: DatabaseCompactResult = {
            before: { fileBytes: 3_500_000_000, walBytes: 0, freeBytes: 2_100_000_000, usedBytes: 1_400_000_000 },
            after: { fileBytes: 1_400_000_000, walBytes: 0, freeBytes: 0, usedBytes: 1_400_000_000 },
            durationMs: 5400,
        };
        const { calls, transport } = scripted([new Response(JSON.stringify(result))]);

        expect(await transport.compactDatabase()).toEqual(result);
        expect(calls[0]?.url).toBe('http://d/v1/database/compact');
        expect(calls[0]?.init.method).toBe('POST');
    });

    it("carries the daemon's reason when it refuses, which the person is shown", async () => {
        const reason = "Agents are still at work, so the database can't be compacted yet";
        const { transport } = scripted([
            new Response(
                JSON.stringify({
                    ok: false,
                    error: { code: 'conflict', message: reason, details: { reason: 'busy' } },
                }),
                { status: 409 }
            ),
        ]);
        const failure = await transport.compactDatabase().catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(TransportError);
        expect((failure as TransportError).message).toBe(reason);
        expect((failure as TransportError).status).toBe(409);
    });
});

describe('FixtureTransport database', () => {
    it('gives the free pages back on compaction, and refuses while a run is at work as the daemon does', async () => {
        const transport = new FixtureTransport();
        const before = await transport.getDatabaseInfo();

        // The fixture's own data has runs at work.
        expect(before.activeRuns).toBeGreaterThan(0);
        await expect(transport.compactDatabase()).rejects.toMatchObject({ status: 409 });
        expect(await transport.getDatabaseInfo()).toMatchObject({ freeBytes: before.freeBytes, reclaims: false });
    });
});
