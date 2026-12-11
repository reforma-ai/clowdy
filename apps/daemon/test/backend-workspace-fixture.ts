import { expect, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { startHarness } from './helpers';

import type { BackendWorkspaceSession } from '@clowdy/protocol';
import type { DaemonOptions } from '../src/daemon';

/** What a test opened, closed by `closeFixtures`. Each importing test file registers its own hooks (`afterEach`). */
export const cleanup: (() => unknown)[] = [];
export async function closeFixtures(): Promise<void> {
    setSystemTime();
    for (const close of cleanup.splice(0).reverse()) await close();
}

/** A disposable backend and a disposable native daemon enrolled in it as a machine. */
export async function fixture(daemon: DaemonOptions = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'workspace-sessions-'));
    const store = new BackendStore(dir);
    const { admin, client, user, team } = store.bootstrap()!;
    const server = startBackend(store);
    const url = `http://127.0.0.1:${server.port}`;
    const h = await startHarness({}, daemon);
    cleanup.push(
        () => rmSync(dir, { recursive: true, force: true }),
        () => store.close(),
        () => server.stop(true),
        () => h.stop()
    );
    const machines = new BackendMachines(store);
    const code = machines.createPairing(client.principal).code;
    const paired = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, code, name: 'Workspace' }),
    });
    expect(paired.status).toBe(200);
    const { machine } = (await paired.json()) as { machine: { id: string } };
    const call = (token: string, path: string, method = 'GET', init: RequestInit = {}) =>
        fetch(`${url}${path}`, {
            ...init,
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                ...(init.headers as Record<string, string>),
            },
        });
    const open = (token: string) => call(token, `/v1/machines/${machine.id}/workspace-sessions`, 'POST');
    const connect = async (token: string) => {
        for (let i = 0; i < 150; i++) {
            const response = await open(token);
            if (response.ok) return (await response.json()) as BackendWorkspaceSession;
            await Bun.sleep(20);
        }
        throw new Error('Workspace worker did not connect');
    };
    const session = await connect(client.token);
    /** A native request through a session: `target` is the daemon's own path after `/v1/`. */
    const remote = (token: string, id: string, target: string, method = 'GET', init: RequestInit = {}) =>
        call(token, `/v1/workspace-sessions/${id}/${target}`, method, init);
    return { store, machines, machine, client, admin, user, team, h, url, call, open, connect, session, remote };
}

/** Reads Server-Sent Events frames as they arrive. */
export function frames(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const seen: string[] = [];
    let ended = false;
    let failed = false;
    const reading = (async () => {
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                text += decoder.decode(value, { stream: true });
                let at = text.indexOf('\n\n');
                while (at >= 0) {
                    seen.push(text.slice(0, at));
                    text = text.slice(at + 2);
                    at = text.indexOf('\n\n');
                }
            }
            ended = true;
        } catch {
            failed = true;
        }
    })();
    return {
        seen,
        get closed() {
            return ended || failed;
        },
        async until(match: (frame: string) => boolean, ms = 5000): Promise<string> {
            const start = Date.now();
            for (;;) {
                const found = seen.find(match);
                if (found) return found;
                if (ended || failed || Date.now() - start > ms) throw new Error('No matching frame');
                await Bun.sleep(10);
            }
        },
        async closedWithin(ms: number): Promise<boolean> {
            await Promise.race([reading, Bun.sleep(ms)]);
            return ended || failed;
        },
        cancel: () => reader.cancel().catch(() => {}),
    };
}
export const idOf = (frame: string) => Number(/^id: (\d+)$/m.exec(frame)?.[1]);
export const isEvent = (frame: string) => /^event: clowdy$/m.test(frame);
