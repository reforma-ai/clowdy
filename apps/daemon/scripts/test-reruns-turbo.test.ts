import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const runner = resolve(import.meta.dir, 'test-reruns.ts');
const turbo = resolve(import.meta.dir, '../../../node_modules/turbo/bin/turbo');
const pass = "import {test,expect} from 'bun:test'; test('works',()=>expect(1).toBe(1));";
const fail = "import {test,expect} from 'bun:test'; test('fails',()=>expect(1).toBe(2));";

test('Turbo caches successes but not failures, and reruns identify the last actual execution', () => {
    const root = mkdtempSync(join(tmpdir(), 'daemon-turbo-'));
    const daemon = join(root, 'packages/daemon');
    mkdirSync(daemon, { recursive: true });
    const write = (path: string, text: string) => writeFileSync(join(root, path), text);
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('TURBO_') && key !== 'CI')
    );
    const command = (args: string[], cwd = root) => Bun.spawnSync(args, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
    try {
        write(
            'package.json',
            JSON.stringify({ name: 'fixture', private: true, packageManager: 'bun@1.4.4', workspaces: ['packages/*'] })
        );
        write('turbo.json', JSON.stringify({ tasks: { test: { outputs: [] } } }));
        write('.gitignore', 'node_modules\n.turbo\n.daemon-test-reruns\n');
        write(
            'packages/daemon/package.json',
            JSON.stringify({
                name: 'fixture-daemon',
                scripts: { test: `bun "${runner}" record`, 'test:failed': `bun "${runner}" failed` },
            })
        );
        write('packages/daemon/example.test.ts', pass);
        expect(command(['git', 'init', '-q']).exitCode).toBe(0);
        expect(command([process.execPath, 'install', '--ignore-scripts']).exitCode).toBe(0);
        const first = command([process.execPath, turbo, 'run', 'test']);
        expect(first.exitCode).toBe(0);
        expect(first.stdout.toString()).toContain('cache miss');
        const journal = join(daemon, '.daemon-test-reruns/state.json');
        const state = readFileSync(journal, 'utf8');
        const cached = command([process.execPath, turbo, 'run', 'test']);
        expect(cached.exitCode).toBe(0);
        expect(cached.stdout.toString()).toContain('cache hit');
        expect(readFileSync(journal, 'utf8')).toBe(state);
        write('packages/daemon/example.test.ts', fail);
        const failed = command([process.execPath, turbo, 'run', 'test']);
        expect(failed.exitCode).toBe(1);
        expect(failed.stdout.toString()).toContain('cache miss');
        const failedAgain = command([process.execPath, turbo, 'run', 'test']);
        expect(failedAgain.exitCode).toBe(1);
        expect(failedAgain.stdout.toString()).toContain('cache miss');
        const failureState = readFileSync(journal, 'utf8');
        expect(JSON.parse(failureState).pending).toEqual(['example.test.ts']);
        const stillFailed = command([process.execPath, 'run', 'test:failed'], daemon);
        expect(stillFailed.exitCode).toBe(1);
        expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual(['example.test.ts']);
        write('packages/daemon/example.test.ts', pass);
        const reverted = command([process.execPath, turbo, 'run', 'test']);
        expect(reverted.exitCode).toBe(0);
        expect(reverted.stdout.toString()).toContain('cache hit');
        expect(readFileSync(journal, 'utf8')).toBe(failureState);
        const retry = command([process.execPath, 'run', 'test:failed'], daemon);
        expect(retry.exitCode).toBe(0);
        expect(retry.stdout.toString()).toContain('Turbo may have used a cached result since');
        expect(retry.stdout.toString()).toContain('not a full verification');
        expect(JSON.parse(readFileSync(journal, 'utf8')).pending).toEqual([]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
