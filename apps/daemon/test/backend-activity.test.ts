import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { BackendSpace, BackendTask } from '@clowdy/protocol';
import type { BackendBootstrap } from '../src/backend/store';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test('standalone backend startup does not create an embedded activity journal even when CLOWDY_BACKEND_LOCAL is set', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-activity-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));

    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/backend/main.ts')], {
        env: { CLOWDY_BACKEND_DATA_DIR: directory, CLOWDY_BACKEND_LOCAL: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const stop = async () => {
        if (child.exitCode === null) child.kill();
        await child.exited;
    };
    cleanups.push(stop);

    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    if (!value) throw new Error(await new Response(child.stderr).text());
    const { url } = JSON.parse(new TextDecoder().decode(value)) as { url: string };
    const { client, team } = JSON.parse(
        readFileSync(join(directory, 'local-credentials.json'), 'utf8')
    ) as BackendBootstrap;

    const call = async <T>(method: string, path: string, body: unknown): Promise<T> => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${client.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}`);
        return response.json() as Promise<T>;
    };

    const space = await call<BackendSpace>('POST', 'spaces', { teamId: team.id, name: 'Engineering' });
    const task = await call<BackendTask>('POST', `spaces/${space.id}/tasks`, { title: 'Hosted task' });
    await call<BackendTask>('PATCH', `spaces/${space.id}/tasks/${task.id}`, { status: 'done' });
    await stop();

    using db = new Database(join(directory, 'backend.sqlite'), { readonly: true });
    expect(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='activity_events'").get()).toBeNull();
});
