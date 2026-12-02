import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { Maintenance } from '../src/providers/maintenance';
import { outputTail, updateCommand } from '../src/providers/updater';

import type { Provider } from '../src/providers/types';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A fake `claude` the person installed: `--version` prints the version kept in a file, `update` runs `onUpdate` (a shell snippet). Nothing here is a real updater.
 * The snippet may write the next version with `echo 2.2.0 > "$dir/version"`.
 */
function fakeCli(bin: string, name: string, version: string, onUpdate: string): string {
    const program = join(bin, name);
    writeFileSync(join(bin, `${name}.version`), version);
    writeFileSync(
        program,
        `#!/bin/sh
dir="${bin}"
case "$1" in
  --version) echo "$(cat "$dir/${name}.version") (fake)" ;;
  update)
    ${onUpdate.replaceAll('$dir/version', `$dir/${name}.version`)}
    ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o755 }
    );
    return program;
}

function setup(id = 'claude', options: { now?: () => number; provider?: (original: Provider) => Provider } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-updater-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const original = PROVIDERS.find(provider => provider.spec.id === id)!;
    const provider = options.provider?.(original) ?? original;
    const discovery = new Discovery({ env: { PATH: `${bin}:/bin` }, loginPath: async () => '', installDirs: [] });
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery,
        runtime: async () => process.execPath,
        providers: [provider],
    });
    const announced: number[] = [];
    const maintenance = new Maintenance(
        registry,
        new Map([[id, provider]]),
        join(dir, 'data'),
        () => announced.push(1),
        options.now
    );
    const info = async () => maintenance.decorate((await registry.list())[0]!);
    const settle = async () => {
        for (let attempt = 0; attempt < 300; attempt++) {
            const result = await info();
            if (result.maintenance?.state !== 'running') return result;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Maintenance did not finish');
    };
    return { dir, bin, registry, maintenance, info, settle, announced, provider };
}

describe('update through the CLI`s own updater', () => {
    test('offers an update of a copy the person installed and runs its updater, then reads the version again', async () => {
        const s = setup();
        fakeCli(s.bin, 'claude', '2.1.0', 'echo 2.2.0 > "$dir/version"; echo "Updated to version 2.2.0"');
        const before = await s.info();
        expect(before).toMatchObject({ version: '2.1.0', canUpdate: true, updateCommand: 'claude update' });
        s.maintenance.start('claude', 'update');
        expect((await s.info()).maintenance).toEqual({ state: 'running', action: 'update' });
        const after = await s.settle();
        expect(after.version).toBe('2.2.0');
        expect(after.maintenance).toEqual({ state: 'done', action: 'update', message: 'Updated from 2.1.0 to 2.2.0' });
        expect(after.path).toBe(before.path);
        expect(s.announced.length).toBeGreaterThanOrEqual(2);
        s.maintenance.stop();
    });

    test('says what the CLI said when it found nothing newer', async () => {
        const s = setup();
        fakeCli(s.bin, 'claude', '2.1.0', 'echo "Claude Code is up to date (2.1.0)"');
        s.maintenance.start('claude', 'update');
        const result = await s.settle();
        expect(result.version).toBe('2.1.0');
        expect(result.maintenance).toEqual({
            state: 'done',
            action: 'update',
            message: 'Claude Code is up to date (2.1.0)',
        });
        s.maintenance.stop();
    });

    test('fails with the CLI`s own message and allows another try', async () => {
        const s = setup();
        const marker = join(s.bin, 'broken');
        writeFileSync(marker, '');
        fakeCli(
            s.bin,
            'claude',
            '2.1.0',
            `if [ -e "${marker}" ]; then
      printf '\\033[31mError: EACCES: permission denied, rename /x/claude\\033[0m\\n' >&2
      echo "Update failed" >&2
      exit 1
    fi
    echo 2.2.0 > "$dir/version"; echo "Updated to version 2.2.0"`
        );
        s.maintenance.start('claude', 'update');
        const failed = await s.settle();
        expect(failed.version).toBe('2.1.0');
        expect(failed.maintenance).toEqual({
            state: 'failed',
            action: 'update',
            message: 'Error: EACCES: permission denied, rename /x/claude Update failed',
        });
        expect(failed.canUpdate).toBe(true);
        rmSync(marker);
        s.maintenance.start('claude', 'update');
        const retried = await s.settle();
        expect(retried).toMatchObject({ version: '2.2.0', maintenance: { state: 'done' } });
        s.maintenance.stop();
    });

    test('gives the updater the probe environment, without the keys an agent run never gets', async () => {
        const s = setup();
        const seen = join(s.dir, 'seen');
        fakeCli(
            s.bin,
            'claude',
            '2.1.0',
            `echo "path=$PATH key=\${ANTHROPIC_API_KEY:-none} cwd=$(pwd)" > "${seen}"; echo up to date`
        );
        const original = process.env.ANTHROPIC_API_KEY;
        process.env.ANTHROPIC_API_KEY = 'sk-test-secret';
        try {
            s.maintenance.start('claude', 'update');
            await s.settle();
        } finally {
            if (original === undefined) delete process.env.ANTHROPIC_API_KEY;
            else process.env.ANTHROPIC_API_KEY = original;
        }
        const text = readFileSync(seen, 'utf8');
        expect(text).toContain(`path=${s.bin}`);
        expect(text).toContain('key=none');
        expect(text).not.toContain('sk-test-secret');
        s.maintenance.stop();
    });

    test('does not run for a program the person chose by hand, a copy that is not ready or one without an updater', async () => {
        const s = setup();
        const marker = join(s.dir, 'ran');
        const program = fakeCli(s.bin, 'claude', '2.1.0', `echo ran > "${marker}"`);
        s.registry.update('claude', { path: program });
        const chosen = await s.info();
        expect(chosen.canUpdate).toBeUndefined();
        expect(chosen.updateCommand).toBeUndefined();
        s.maintenance.start('claude', 'update');
        expect((await s.settle()).maintenance?.state).toBe('failed');
        expect(existsSync(marker)).toBe(false);
        s.registry.update('claude', { path: null });
        s.registry.update('claude', { enabled: false });
        expect((await s.info()).canUpdate).toBeUndefined();

        const plain = setup('claude', { provider: original => ({ ...original, updater: undefined }) });
        fakeCli(plain.bin, 'claude', '2.1.0', `echo ran > "${marker}"`);
        expect((await plain.info()).canUpdate).toBeUndefined();
        s.maintenance.stop();
        plain.maintenance.stop();
    });

    test('keeps a finished update on the card for ten minutes, not longer', async () => {
        let now = 1_000_000;
        const s = setup('claude', { now: () => now });
        fakeCli(s.bin, 'claude', '2.1.0', 'echo 2.2.0 > "$dir/version"');
        s.maintenance.start('claude', 'update');
        expect((await s.settle()).maintenance?.state).toBe('done');
        now += 9 * 60_000;
        expect((await s.info()).maintenance?.state).toBe('done');
        now += 2 * 60_000;
        expect((await s.info()).maintenance).toBeUndefined();
        s.maintenance.stop();
    });

    test('a copy that changes again after an update is not reported as an unverified install', async () => {
        const s = setup();
        const program = fakeCli(s.bin, 'claude', '2.1.0', 'echo 2.2.0 > "$dir/version"');
        s.maintenance.start('claude', 'update');
        expect((await s.settle()).maintenance?.state).toBe('done');
        // Its own background updater, or the person, moves it on.
        writeFileSync(join(s.bin, 'claude.version'), '2.3.0');
        s.registry.refresh();
        const later = await s.info();
        expect(later.version).toBe('2.3.0');
        expect(later.maintenance?.state).toBe('done');
        expect(later.path).toBe(program);
        s.maintenance.stop();
    });

    test('stopping the daemon ends a running updater and reports no failure', async () => {
        const s = setup();
        const pidFile = join(s.dir, 'pid');
        fakeCli(s.bin, 'claude', '2.1.0', `echo $$ > "${pidFile}"; exec /bin/sleep 30`);
        s.maintenance.start('claude', 'update');
        for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 10));
        const pid = Number(readFileSync(pidFile, 'utf8'));
        s.maintenance.stop();
        for (let i = 0; i < 200; i++) {
            try {
                process.kill(pid, 0);
            } catch {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('The updater was still running after the daemon stopped');
    });

    test('rejects a second update of the same client while one runs', async () => {
        const s = setup();
        fakeCli(s.bin, 'claude', '2.1.0', 'exec /bin/sleep 30');
        s.maintenance.start('claude', 'update');
        expect(() => s.maintenance.start('claude', 'update')).toThrow();
        s.maintenance.stop();
    });

    test('Codex is updated by `codex update` as well', async () => {
        const s = setup('codex');
        fakeCli(s.bin, 'codex', '0.171.0', 'echo 0.172.0 > "$dir/version"');
        expect(await s.info()).toMatchObject({ canUpdate: true, updateCommand: 'codex update' });
        s.maintenance.start('codex', 'update');
        const result = await s.settle();
        expect(result).toMatchObject({
            version: '0.172.0',
            maintenance: { state: 'done', message: 'Updated from 0.171.0 to 0.172.0' },
        });
        s.maintenance.stop();
    });
});

describe('what the updater printed', () => {
    test('keeps the last lines without colours, cursor moves or progress redraws', () => {
        expect(outputTail('\u001B[1mDownloading\u001B[0m\n10%\r50%\r100%\nInstalling\nDone: 2.2.0\n')).toBe(
            '100% Installing Done: 2.2.0'
        );
        expect(outputTail('\n\n  \n')).toBe('');
        const long = outputTail(`${'x'.repeat(1000)}\n`);
        expect(long.length).toBeLessThanOrEqual(401);
        expect(long.startsWith('…')).toBe(true);
    });

    test('names the command a person would type', () => {
        expect(updateCommand(PROVIDERS.find(provider => provider.spec.id === 'claude')!)).toBe('claude update');
        expect(updateCommand({ spec: { id: 'x', programs: ['x'] } } as unknown as Provider)).toBeUndefined();
    });
});
