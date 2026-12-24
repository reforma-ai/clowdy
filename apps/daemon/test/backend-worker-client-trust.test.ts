import { afterAll, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { classifyBackendWorkspaceRoute, ROUTES } from '@clowdy/protocol';

import { LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { workerStoreFor } from '../src/backend/client';
import { startServer } from '../src/http/server';
import { cleanTempDirs, startHarness } from './helpers';

afterAll(cleanTempDirs);

test('physical client confirmation uses the enrolled credential only for direct local owner requests and the host CLI', async () => {
    const backendId = 'backend_test';
    const token = 'worker-test-credential';
    const expiresAt = Date.now() + 60_000;
    const pending = { id: 'request_test', clientId: 'client_test', name: 'New device', expiresAt };
    const code = { code: 'ABCD-EFGH', expiresAt };
    const calls: string[] = [];
    const upstream = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
            expect(request.headers.get('authorization')).toBe(`Bearer ${token}`);
            const pathname = new URL(request.url).pathname;
            calls.push(`${request.method} ${pathname}`);
            if (pathname === '/v1/client-trust/physical-requests') {
                return Response.json({ requests: [{ ...pending, token }] });
            }
            if (pathname === '/v1/client-trust/physical-confirm-desktop') {
                expect(await request.json()).toMatchObject({ desktopToken: 'desktop-test-credential' });
                return Response.json({ confirmed: true, token });
            }
            expect(pathname).toBe('/v1/client-trust/physical-code');
            expect(await request.json()).toEqual(
                calls.length === 2 ? { requestId: pending.id, ifUnissued: true } : { requestId: pending.id }
            );
            return Response.json({ ...code, token });
        },
    });
    const h = await startHarness();
    const local = startServer({ services: h.daemon.services, startedAt: Date.now(), version: '1.0.0', shutdown() {} });
    try {
        workerStoreFor(h.config.dataDir).saveMembership({
            backendId,
            url: upstream.url.origin,
            token,
            machineId: 'machine_test',
            ca: null,
        });
        const listPath = ROUTES.backendWorkerClientTrust(backendId);
        const codePath = ROUTES.backendWorkerClientTrustCode(backendId);
        const confirmPath = ROUTES.backendWorkerClientTrustConfirmDesktop(backendId);
        const url = `http://127.0.0.1:${local.port}`;
        const codeInput = {
            method: 'POST',
            body: JSON.stringify({ requestId: pending.id }),
            headers: { 'content-type': 'application/json', authorization: `Bearer ${h.config.token}` },
        };
        const confirmInput = (backendUrl: string, machineId: string, backendCa: string | null = null) => ({
            ...codeInput,
            body: JSON.stringify({ backendUrl, backendCa, machineId, desktopToken: 'desktop-test-credential' }),
        });

        expect(classifyBackendWorkspaceRoute('GET', listPath, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', codePath, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', confirmPath, 'http')).toBeNull();
        expect((await fetch(`${url}${listPath}`)).status).toBe(401);
        for (const actor of [LOCAL_OWNER_ACTOR, memberActor(backendId, 'member_test')]) {
            expect((await local.dispatch(new Request(`${url}${listPath}`), actor)).status).toBe(403);
            expect((await local.dispatch(new Request(`${url}${codePath}`, codeInput), actor)).status).toBe(403);
            const input = confirmInput(upstream.url.origin, 'machine_test');
            expect((await local.dispatch(new Request(`${url}${confirmPath}`, input), actor)).status).toBe(403);
        }
        for (const input of [
            confirmInput(url, 'machine_test'),
            confirmInput(upstream.url.origin, 'other_machine'),
            confirmInput(upstream.url.origin, 'machine_test', 'different CA'),
        ]) {
            expect(await (await fetch(`${url}${confirmPath}`, input)).json()).toEqual({ confirmed: false });
        }
        expect(calls).toEqual([]);

        const listed = await fetch(`${url}${listPath}`, { headers: codeInput.headers });
        expect(listed.headers.get('cache-control')).toBe('no-store');
        expect(await listed.json()).toEqual({ requests: [pending] });
        const shown = await fetch(`${url}${codePath}`, {
            ...codeInput,
            body: JSON.stringify({ requestId: pending.id, ifUnissued: true }),
        });
        expect(shown.headers.get('cache-control')).toBe('no-store');
        expect(await shown.json()).toEqual(code);
        const confirmed = await fetch(`${url}${confirmPath}`, confirmInput(upstream.url.origin, 'machine_test'));
        expect(confirmed.headers.get('cache-control')).toBe('no-store');
        expect(await confirmed.json()).toEqual({ confirmed: true });

        const cli = async (...args: string[]) => {
            const entry = fileURLToPath(new URL('../src/backend/worker/cli.ts', import.meta.url));
            const child = Bun.spawn([process.execPath, entry, 'client-trust', backendId, ...args], {
                env: { ...process.env, CLOWDY_DATA_DIR: h.config.dataDir },
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const [status, stdout, stderr] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ]);
            expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
            return stdout;
        };
        expect(await cli()).toBe(`${pending.id}\t"${pending.name}"\n`);
        expect(await cli(pending.id)).toBe(
            `Confirmation code: ${code.code}\nExpires at ${new Date(expiresAt).toISOString()}\n`
        );
        expect(calls).toEqual([
            'GET /v1/client-trust/physical-requests',
            'POST /v1/client-trust/physical-code',
            'POST /v1/client-trust/physical-confirm-desktop',
            'GET /v1/client-trust/physical-requests',
            'POST /v1/client-trust/physical-code',
        ]);
    } finally {
        await local.stop(true);
        await h.stop();
        await upstream.stop(true);
    }
});
