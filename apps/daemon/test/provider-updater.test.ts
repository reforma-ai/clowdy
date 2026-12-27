import { afterEach, describe, expect, test } from 'bun:test';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { readCursorAbout } from '../src/providers/cursor/update';
import { Maintenance } from '../src/providers/maintenance';
import { ReleaseChecks } from '../src/providers/releases';
import { ProvidersService } from '../src/providers/service';
import { outputLog, outputTail, readCheckJson, runCheck, updateCommand } from '../src/providers/updater';
import { runTerminalOperation } from '../src/terminals/operation';
import { TerminalService } from '../src/terminals/service';

import type { Project } from '@clowdy/protocol';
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
    test.skipIf(process.platform === 'win32')(
        'the updater accepts a terminal confirmation and reports the verified version',
        async () => {
            const s = setup();
            fakeCli(
                s.bin,
                'claude',
                '2.1.0',
                'printf "Continue? "; read answer; [ "$answer" = Y ] || exit 1; echo 2.2.0 > "$dir/version"'
            );
            const terminals = new TerminalService();
            const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: s.dir }] } as unknown as Project;
            const maintenance = new Maintenance(
                s.registry,
                new Map([['claude', s.provider]]),
                join(s.dir, 'data'),
                () => {},
                undefined,
                undefined,
                undefined,
                (command, signal, onStart) => runTerminalOperation(terminals, project, command, signal, onStart)
            );
            try {
                maintenance.start('claude', 'update');
                let current;
                for (let attempt = 0; attempt < 300; attempt++) {
                    current = maintenance.decorate((await s.registry.list())[0]!);
                    if (current.maintenance?.terminal) break;
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                expect(current?.maintenance?.terminal).toBeDefined();
                expect(current?.version).toBe('2.1.0');
                terminals.require(current!.maintenance!.terminal!.id).write('Y\r');
                for (let attempt = 0; attempt < 300; attempt++) {
                    current = maintenance.decorate((await s.registry.list())[0]!);
                    if (current.maintenance?.state !== 'running') break;
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                expect(current).toMatchObject({ version: '2.2.0', maintenance: { state: 'done' } });
            } finally {
                maintenance.stop();
                terminals.stop();
            }
        }
    );

    test('offers an update of a copy the person installed and runs its updater, then reads the version again', async () => {
        const s = setup();
        fakeCli(s.bin, 'claude', '2.1.0', 'echo 2.2.0 > "$dir/version"; echo "Updated to version 2.2.0"');
        const before = await s.info();
        expect(before).toMatchObject({ version: '2.1.0', canUpdate: true, updateCommand: 'claude update' });
        s.maintenance.start('claude', 'update');
        expect((await s.info()).maintenance).toEqual({ state: 'running', action: 'update' });
        const after = await s.settle();
        expect(after.version).toBe('2.2.0');
        expect(after.maintenance).toEqual({
            state: 'done',
            action: 'update',
            message: 'Updated from 2.1.0 to 2.2.0',
            log: 'Updated to version 2.2.0\n',
        });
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
            log: 'Claude Code is up to date (2.1.0)\n',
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
            log: 'Error: EACCES: permission denied, rename /x/claude\nUpdate failed\n',
        });
        expect(failed.canUpdate).toBe(true);
        rmSync(marker);
        s.maintenance.start('claude', 'update');
        const retried = await s.settle();
        expect(retried).toMatchObject({ version: '2.2.0', maintenance: { state: 'done' } });
        s.maintenance.stop();
    });

    test('gives the updater the person`s environment and what they saved, keys included, and none of a run`s tuning', async () => {
        const s = setup();
        const seen = join(s.dir, 'seen');
        fakeCli(
            s.bin,
            'claude',
            '2.1.0',
            `echo "path=$PATH key=\${ANTHROPIC_API_KEY:-none} omit=\${npm_config_omit:-none} tuning=\${CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH:-none} saved=\${SAVED_BY_PERSON:-none} cwd=$(pwd)" > "${seen}"; echo up to date`
        );
        // The daemon this test runs in may itself have been started by an agent: what a run adds is what must not be here, so start from a clean environment.
        const names = ['ANTHROPIC_API_KEY', 'npm_config_omit', 'CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH'];
        const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
        for (const name of names) delete process.env[name];
        process.env.ANTHROPIC_API_KEY = 'sk-test-secret';
        s.registry.update('claude', { env: { SAVED_BY_PERSON: 'yes' } });
        try {
            s.maintenance.start('claude', 'update');
            await s.settle();
        } finally {
            for (const name of names) {
                if (original[name] === undefined) delete process.env[name];
                else process.env[name] = original[name];
            }
        }
        const text = readFileSync(seen, 'utf8');
        expect(text).toContain(`path=${s.bin}`);
        // Nothing of the provider is taken away: the updater runs as the person's own program would.
        expect(text).toContain('key=sk-test-secret');
        // What a run of the agent starts with is not what its updater needs: an npm-installed client would be left without its binary.
        expect(text).toContain('omit=none');
        expect(text).toContain('tuning=none');
        expect(text).toContain('saved=yes');
        // Not the shared temporary folder, where another user of a server could leave settings for it.
        const neutral = join(s.dir, 'data', 'neutral');
        expect(text).toContain(`cwd=${realpathSync(neutral)}\n`);
        expect(statSync(neutral).mode & 0o777).toBe(0o700);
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
        const told = s.announced.length;
        s.maintenance.stop();
        for (let i = 0; i < 200; i++) {
            try {
                process.kill(pid, 0);
            } catch {
                // It stopped, and the daemon neither calls that a failure nor tells the clients about it.
                await new Promise(resolve => setTimeout(resolve, 50));
                expect((await s.info()).maintenance?.state).toBe('running');
                expect(s.announced.length).toBe(told);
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

    test('keeps bounded multiline output without terminal controls', () => {
        expect(outputLog('\u001b[31mfirst\u001b[0m\nsecond\n')).toBe('first\nsecond\n');
        expect(outputLog('x'.repeat(5000)).length).toBe(4096);
    });

    test('names the command a person would type', () => {
        expect(updateCommand(PROVIDERS.find(provider => provider.spec.id === 'claude')!)).toBe('claude update');
        expect(updateCommand({ spec: { id: 'x', programs: ['x'] } } as unknown as Provider)).toBeUndefined();
    });
});

describe('the CLI`s own check', () => {
    // What `grok update --check --json` and `cursor-agent about --format json` printed on 2026-12-02, with the account left out.
    const grok =
        '{"currentVersion":"1.0.98","latestVersion":"1.0.99","updateAvailable":true,"installer":"npm","channel":"stable","autoUpdate":null,"error":null}';
    const cursor =
        '{"cliVersion":"2026.12.02-5c6ebdc","latestStatus":"update_available","latestVersion":"2026.12.02-8b70b6c","model":"x"}';

    test('reads the answer of a CLI that prints JSON, and nothing it does not understand', () => {
        expect(readCheckJson(grok)).toEqual({ latestVersion: '1.0.99', updateAvailable: true });
        expect(readCheckJson(grok.replace('true,"installer"', 'false,"installer"'))).toEqual({
            latestVersion: '1.0.99',
            updateAvailable: false,
        });
        expect(readCheckJson(grok.replace('"error":null', '"error":"offline"'))).toBeUndefined();
        expect(readCheckJson('{"latestVersion":"1.0.99"}')).toBeUndefined();
        expect(readCheckJson('not json')).toBeUndefined();
        expect(readCheckJson('[]')).toBeUndefined();
        expect(readCursorAbout(cursor)).toEqual({ latestVersion: '2026.12.02-8b70b6c', updateAvailable: true });
        expect(readCursorAbout(cursor.replace('update_available', 'up_to_date').replace('8b70b6c', '5c6ebdc'))).toEqual(
            { latestVersion: '2026.12.02-5c6ebdc', updateAvailable: false }
        );
        // A status it has not seen with a version that differs is not an answer.
        expect(readCursorAbout(cursor.replace('update_available', 'brand_new'))).toBeUndefined();
        expect(readCursorAbout('{"cliVersion":"1"}')).toBeUndefined();
    });

    /** A fake `cursor-agent`: `about` says what the files say, `update` moves the installed version to the newest. */
    function fakeCursor(bin: string) {
        writeFileSync(join(bin, 'cursor-agent.version'), '2026.12.02-5c6ebdc');
        writeFileSync(join(bin, 'cursor-agent.latest'), '2026.12.02-8b70b6c');
        writeFileSync(
            join(bin, 'cursor-agent'),
            `#!/bin/sh
dir="${bin}"
installed="$(cat "$dir/cursor-agent.version")"
latest="$(cat "$dir/cursor-agent.latest")"
case "$1" in
  --version) echo "$installed" ;;
  about)
    [ "$2" = "--format" ] && [ "$3" = "json" ] || exit 2
    if [ "$installed" = "$latest" ]; then status=up_to_date; else status=update_available; fi
    echo "{\\"cliVersion\\":\\"$installed\\",\\"latestStatus\\":\\"$status\\",\\"latestVersion\\":\\"$latest\\"}"
    ;;
  update) echo "$latest" > "$dir/cursor-agent.version"; echo "Updated" ;;
  *) exit 2 ;;
esac
`,
            { mode: 0o755 }
        );
    }

    test('Cursor is offered its update by its own check, runs it, and is current afterwards', async () => {
        const s = setup('cursor', {
            // No account or usage reads: they would ask the network.
            provider: original => ({ ...original, read: undefined, login: undefined }),
        });
        fakeCursor(s.bin);
        const service = new ProvidersService({
            registry: s.registry,
            providers: [s.provider],
            announce: () => undefined,
            dataDir: join(s.dir, 'data'),
            fetch: (async () => {
                throw new Error('offline');
            }) as unknown as typeof fetch,
        });
        const view = async () => service.decorate(await s.registry.list())[0]!;
        const until = async (done: (info: Awaited<ReturnType<typeof view>>) => boolean) => {
            for (let attempt = 0; attempt < 300; attempt++) {
                const info = await view();
                if (done(info)) return info;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error('The card did not reach the state');
        };

        const offered = await until(info => info.release?.state === 'available');
        expect(offered).toMatchObject({
            canUpdate: true,
            updateCommand: 'cursor-agent update',
            version: '2026.12.02-5c6ebdc',
            release: { state: 'available', latestVersion: '2026.12.02-8b70b6c' },
        });
        service.maintain('cursor', 'update');
        const done = await until(info => info.maintenance?.state === 'done');
        expect(done).toMatchObject({
            version: '2026.12.02-8b70b6c',
            maintenance: { message: 'Updated from 2026.12.02-5c6ebdc to 2026.12.02-8b70b6c' },
        });
        expect((await until(info => info.release?.state === 'current')).release).toEqual({
            state: 'current',
            latestVersion: '2026.12.02-8b70b6c',
        });
        service.stop();
    });

    test('Grok`s own check and updater, as grok.ts is meant to declare them, offer and run the update', async () => {
        // The data `grok.ts` takes (CLO-486 owns the file): `updater: { args: ['update'], check: { args: ['update', '--check', '--json'], read: readCheckJson } }`.
        const s = setup('grok', {
            provider: original => ({
                ...original,
                updater: { args: ['update'], check: { args: ['update', '--check', '--json'], read: readCheckJson } },
            }),
        });
        const program = join(s.bin, 'grok');
        writeFileSync(join(s.bin, 'grok.version'), '1.0.98');
        writeFileSync(
            program,
            `#!/bin/sh
dir="${s.bin}"
installed="$(cat "$dir/grok.version")"
case "$1" in
  --version) echo "grok $installed (11c359439e88) [stable]" ;;
  update)
    if [ "$2" = "--check" ] && [ "$3" = "--json" ]; then
      if [ "$installed" = "1.0.99" ]; then available=false; else available=true; fi
      echo "{\\"currentVersion\\":\\"$installed\\",\\"latestVersion\\":\\"1.0.99\\",\\"updateAvailable\\":$available,\\"installer\\":\\"npm\\",\\"channel\\":\\"stable\\",\\"autoUpdate\\":null,\\"error\\":null}"
    else
      echo 1.0.99 > "$dir/grok.version"; echo "Updated grok to 1.0.99"
    fi ;;
  *) exit 2 ;;
esac
`,
            { mode: 0o755 }
        );
        const service = new ProvidersService({
            registry: s.registry,
            providers: [{ ...s.provider, read: undefined, login: undefined }],
            announce: () => undefined,
            dataDir: join(s.dir, 'data'),
        });
        const view = async () => service.decorate(await s.registry.list())[0]!;
        const until = async (done: (info: Awaited<ReturnType<typeof view>>) => boolean) => {
            for (let attempt = 0; attempt < 300; attempt++) {
                const info = await view();
                if (done(info)) return info;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error('The card did not reach the state');
        };
        expect(await until(info => info.release?.state === 'available')).toMatchObject({
            version: '1.0.98',
            updateCommand: 'grok update',
            release: { state: 'available', latestVersion: '1.0.99' },
        });
        service.maintain('grok', 'update');
        expect(await until(info => info.maintenance?.state === 'done')).toMatchObject({
            version: '1.0.99',
            maintenance: { message: 'Updated from 1.0.98 to 1.0.99' },
        });
        expect((await until(info => info.release?.state === 'current')).release).toEqual({
            state: 'current',
            latestVersion: '1.0.99',
        });
        service.stop();
    });

    test('a check that fails or is not understood leaves the release unknown, and an override path is not asked', async () => {
        const s = setup('cursor');
        fakeCursor(s.bin);
        const probe = async (id: string) => {
            const target = await s.registry.probeTarget(id);
            return target && { ...target, cwd: s.dir };
        };
        const info = { ...(await s.registry.list())[0]!, canUpdate: true, updateCommand: 'cursor-agent update' };
        const checks = (provider: Provider, fetcher?: typeof fetch) => {
            let wake: () => void = () => {};
            const changed = new Promise<void>(resolve => {
                wake = resolve;
            });
            return {
                changed,
                service: new ReleaseChecks(new Map([['cursor', provider]]), () => wake(), fetcher, Date.now, probe),
            };
        };

        const broken = checks({
            ...s.provider,
            updater: { args: ['update'], check: { args: ['nothing'], read: readCursorAbout } },
        });
        broken.service.decorate(info);
        await broken.changed;
        expect(broken.service.decorate(info).release).toEqual({ state: 'unknown' });
        broken.service.stop();

        const asked = checks(s.provider);
        asked.service.decorate({ ...info, canUpdate: undefined, updateCommand: undefined });
        // Not Clowdy's to update, so the CLI is not asked, and Cursor has no vendor release list: there is no release to say.
        expect(
            asked.service.decorate({ ...info, canUpdate: undefined, updateCommand: undefined }).release
        ).toBeUndefined();
        asked.service.stop();
    });

    test('a provider without its own check keeps the vendor release list for a copy the person installed', async () => {
        const s = setup('codex');
        fakeCli(s.bin, 'codex', '0.171.0', 'echo 0.172.0 > "$dir/version"');
        const service = new ProvidersService({
            registry: s.registry,
            providers: [{ ...s.provider, read: undefined, login: undefined, latestRelease: async () => '0.172.0' }],
            announce: () => undefined,
            dataDir: join(s.dir, 'data'),
        });
        const view = async () => service.decorate(await s.registry.list())[0]!;
        let info = await view();
        for (let attempt = 0; attempt < 300 && info.release?.state !== 'available'; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 10));
            info = await view();
        }
        expect(info).toMatchObject({ canUpdate: true, release: { state: 'available', latestVersion: '0.172.0' } });
        service.stop();
    });

    test('runCheck gives up on a program that says nothing', async () => {
        const s = setup('cursor');
        fakeCursor(s.bin);
        const target = { ...(await s.registry.probeTarget('cursor'))!, cwd: s.dir };
        const provider = {
            ...s.provider,
            updater: { args: ['update'], check: { args: ['--version'], read: readCursorAbout } },
        };
        await expect(runCheck(provider, target, new AbortController().signal)).rejects.toThrow();
        await expect(runCheck(s.provider, target, new AbortController().signal)).resolves.toEqual({
            latestVersion: '2026.12.02-8b70b6c',
            updateAvailable: true,
        });
    });
});

describe('what an update leaves on the card', () => {
    /** A claude whose own channel is behind the vendor's list: the list says 2.2.0, the CLI says it is up to date. */
    async function behindTheList() {
        const s = setup('claude');
        fakeCli(s.bin, 'claude', '2.1.0', 'echo "Claude Code is up to date (2.1.0)"');
        const service = new ProvidersService({
            registry: s.registry,
            providers: [{ ...s.provider, read: undefined, login: undefined, latestRelease: async () => '2.2.0' }],
            announce: () => undefined,
            dataDir: join(s.dir, 'data'),
        });
        const view = async () => service.decorate(await s.registry.list())[0]!;
        const until = async (done: (info: Awaited<ReturnType<typeof view>>) => boolean) => {
            for (let attempt = 0; attempt < 300; attempt++) {
                const info = await view();
                if (done(info)) return info;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error('The card did not reach the state');
        };
        return { s, service, view, until };
    }

    test('stops offering a version the CLI declined, until the copy changes', async () => {
        const { s, service, view, until } = await behindTheList();
        expect((await until(info => info.release?.state === 'available')).release).toMatchObject({
            latestVersion: '2.2.0',
        });
        service.maintain('claude', 'update');
        const after = await until(info => info.maintenance?.state === 'done');
        expect(after).toMatchObject({
            version: '2.1.0',
            maintenance: { message: 'Claude Code is up to date (2.1.0)' },
            release: { state: 'current' },
        });
        // Not even when the release list is asked again.
        service.decorate(await s.registry.list());
        expect((await view()).release?.state).toBe('current');
        // A new version of the program is a new question.
        writeFileSync(join(s.bin, 'claude.version'), '2.1.5');
        s.registry.refresh();
        expect(
            (await until(info => info.version === '2.1.5' && info.release?.state === 'available')).release
        ).toMatchObject({
            latestVersion: '2.2.0',
        });
        service.stop();
    });
});

describe('which providers update themselves', () => {
    // Each is listed only after its CLI's `--help` or its vendor's documentation showed the command (comments in the provider files).
    const commands: Record<string, string> = {
        claude: 'claude update',
        codex: 'codex update',
        cursor: 'cursor-agent update',
        copilot: 'copilot update',
        pi: 'pi update --self',
        hermes: 'hermes update --yes',
        antigravity: 'agy update',
    };

    test.each(Object.entries(commands))('%s runs `%s`', (id, command) => {
        expect(updateCommand(PROVIDERS.find(provider => provider.spec.id === id)!)).toBe(command);
    });

    test('a release list that describes only Clowdy`s own copies is not asked about the person`s own copy', async () => {
        const s = setup('pi');
        fakeCli(s.bin, 'pi', '1.7.0', 'echo up to date');
        let asked = 0;
        const service = new ProvidersService({
            registry: s.registry,
            providers: [
                {
                    ...s.provider,
                    read: undefined,
                    login: undefined,
                    latestRelease: async () => {
                        asked++;
                        return '1.8.0';
                    },
                },
            ],
            announce: () => undefined,
            dataDir: join(s.dir, 'data'),
        });
        const info = service.decorate(await s.registry.list())[0]!;
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(info).toMatchObject({ canUpdate: true, updateCommand: 'pi update --self' });
        expect(info.release).toBeUndefined();
        expect(asked).toBe(0);
        service.stop();
    });

    test('OpenCode has no updater: its vendor documents none', () => {
        expect(PROVIDERS.find(provider => provider.spec.id === 'opencode')?.updater).toBeUndefined();
    });

    test('the program found under another name is the one named on the card', () => {
        const cursor = PROVIDERS.find(provider => provider.spec.id === 'cursor')!;
        expect(updateCommand(cursor, '/home/me/.local/bin/agent')).toBe('agent update');
    });
});
