import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { WorkerStore } from '../src/backend/worker/store';

const directories: string[] = [];
afterEach(() => {
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory() {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-private-'));
    directories.push(dir);
    return dir;
}
function modes(dir: string, name: string) {
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const suffix of ['', '-wal', '-shm']) expect(statSync(join(dir, name + suffix)).mode & 0o777).toBe(0o600);
}
test('worker repairs existing directory, database and live sidecar permissions', () => {
    const dir = directory();
    const first = new WorkerStore(dir);
    try {
        modes(dir, 'backend-worker.sqlite');
        chmodSync(dir, 0o755);
        for (const suffix of ['', '-wal', '-shm']) chmodSync(join(dir, 'backend-worker.sqlite' + suffix), 0o644);
        const second = new WorkerStore(dir);
        try {
            modes(dir, 'backend-worker.sqlite');
        } finally {
            second.close();
        }
    } finally {
        first.close();
    }
});
test('server role creates private SQLite files with a permissive inherited umask', async () => {
    const dir = directory();
    chmodSync(dir, 0o755);
    const child = Bun.spawn(
        [
            process.execPath,
            '-e',
            `process.umask(0); await import(${JSON.stringify(resolve(import.meta.dir, '../src/backend/main.ts'))})`,
        ],
        {
            env: { PATH: process.env.PATH, CLOWDY_BACKEND_DATA_DIR: dir },
            stdout: 'pipe',
            stderr: 'pipe',
        }
    );
    try {
        const reader = child.stdout.getReader();
        const result = await reader.read();
        expect(result.done).toBe(false);
        modes(dir, 'backend.sqlite');
    } finally {
        child.kill();
        await child.exited;
    }
});

test('worker creates private database and sidecars with umask zero', () => {
    const dir = directory();
    const entry = resolve(import.meta.dir, '../src/backend/worker/store.ts');
    const child = Bun.spawnSync([
        process.execPath,
        '-e',
        `
        process.umask(0);
        const { WorkerStore } = await import(${JSON.stringify(entry)});
        const { statSync } = await import('node:fs');
        const store = new WorkerStore(${JSON.stringify(dir)});
        console.log(JSON.stringify(['', '-wal', '-shm'].map(suffix =>
            statSync(${JSON.stringify(join(dir, 'backend-worker.sqlite'))} + suffix).mode & 0o777)));
        store.close();
    `,
    ]);
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual([0o600, 0o600, 0o600]);
});
