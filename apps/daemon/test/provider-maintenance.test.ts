import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { Maintenance } from '../src/providers/maintenance';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-maintenance-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const npm = join(bin, 'npm');
    writeFileSync(
        npm,
        `#!/bin/sh
prefix="$3"
for arg in "$@"; do version="\${arg##*@}"; done
/bin/mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\nprintf "codex-cli %s\\\\n"\\n' "$version" > "$prefix/node_modules/.bin/codex"
/bin/chmod +x "$prefix/node_modules/.bin/codex"
`,
        { mode: 0o755 }
    );
    let latest = '1.0.0';
    const original = PROVIDERS.find(provider => provider.spec.id === 'codex')!;
    const provider = { ...original, latestRelease: async () => latest };
    const discovery = new Discovery({ env: { PATH: `${bin}:/bin` }, loginPath: async () => '', installDirs: [] });
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery,
        runtime: async () => process.execPath,
        providers: [provider],
    });
    const maintenance = new Maintenance(registry, new Map([['codex', provider]]), join(dir, 'data'), () => {});
    const info = async () => maintenance.decorate((await registry.list())[0]!);
    const settle = async () => {
        for (let attempt = 0; attempt < 200; attempt++) {
            const result = await info();
            if (result.maintenance?.state !== 'running') return result;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Maintenance did not finish');
    };
    return {
        dir,
        bin,
        registry,
        maintenance,
        info,
        settle,
        setLatest: (version: string) => {
            latest = version;
        },
    };
}

describe('managed client maintenance', () => {
    test('installs and updates without removing the version an existing session uses', async () => {
        const s = setup();
        expect((await s.info()).canInstall).toBe(true);
        s.maintenance.start('codex', 'install');
        const installed = await s.settle();
        expect(installed.maintenance?.state).toBe('done');
        expect(installed.version).toBe('1.0.0');
        const previous = installed.path!;
        s.setLatest('1.1.0');
        s.maintenance.start('codex', 'update');
        const updated = await s.settle();
        expect(updated.maintenance?.state).toBe('done');
        expect(updated.version).toBe('1.1.0');
        expect(updated.path).not.toBe(previous);
        expect(Bun.file(previous).size).toBeGreaterThan(0);
        s.maintenance.stop();
    });

    test('retains bounded update output for the update window', async () => {
        const s = setup();
        s.maintenance.start('codex', 'install');
        await s.settle();
        s.setLatest('1.1.0');
        const npm = join(s.bin, 'npm');
        const installer = readFileSync(npm, 'utf8');
        writeFileSync(npm, installer.replace('prefix="$3"', 'printf "first line\\nsecond line\\n"\nprefix="$3"'), {
            mode: 0o755,
        });
        s.maintenance.start('codex', 'update');
        const updated = await s.settle();
        expect(updated.maintenance).toMatchObject({ state: 'done', log: 'first line\nsecond line\n' });
        s.maintenance.stop();
    });

    test('releases an interrupted update with inherited pipes and permits a retry', async () => {
        const s = setup();
        const npm = join(s.bin, 'npm');
        const installer = readFileSync(npm);
        s.maintenance.start('codex', 'install');
        const original = await s.settle();
        expect(original.version).toBe('1.0.0');
        s.setLatest('1.1.0');
        const marker = join(s.dir, 'orphan-wrote');
        writeFileSync(
            npm,
            `#!/bin/sh
(/bin/sleep 1; echo orphan > "${marker}") &
kill -KILL $$
`,
            { mode: 0o755 }
        );
        s.maintenance.start('codex', 'update');
        const failed = await s.settle();
        expect(failed.maintenance?.state).toBe('failed');
        expect(failed.path).toBe(original.path);
        writeFileSync(npm, installer, { mode: 0o755 });
        s.maintenance.start('codex', 'update');
        const retried = await s.settle();
        expect(retried).toMatchObject({ version: '1.1.0', maintenance: { state: 'done' } });
        await new Promise(resolve => setTimeout(resolve, 1200));
        expect(existsSync(marker)).toBe(false);
        expect(await Bun.file(original.path!).text()).toContain('1.0.0');
        s.maintenance.stop();
    });

    test('refuses an update when an escaped descendant keeps its output open and allows retry', async () => {
        const s = setup();
        const npm = join(s.bin, 'npm');
        const installer = readFileSync(npm, 'utf8');
        const helper = join(s.dir, 'escape.js');
        const pidFile = join(s.dir, 'escaped.pid');
        try {
            s.maintenance.start('codex', 'install');
            const original = await s.settle();
            expect(original.version).toBe('1.0.0');
            s.setLatest('1.1.0');
            writeFileSync(
                helper,
                `const child = Bun.spawn(['/bin/sleep', '10'], {detached: true, stdout: 'inherit', stderr: 'inherit'});
await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
child.unref();
process.exit(0);
`
            );
            writeFileSync(
                npm,
                `${installer}
exec "${process.execPath}" "${helper}"
`,
                { mode: 0o755 }
            );
            s.maintenance.start('codex', 'update');
            const failed = await s.settle();
            expect(failed.maintenance?.state).toBe('failed');
            expect(failed.path).toBe(original.path);
            writeFileSync(npm, installer, { mode: 0o755 });
            s.maintenance.start('codex', 'update');
            const retried = await s.settle();
            expect(retried).toMatchObject({ version: '1.1.0', maintenance: { state: 'done' } });
        } finally {
            if (existsSync(pidFile)) {
                try {
                    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
                } catch {
                    // The disposable child has already exited.
                }
            }
            s.maintenance.stop();
        }
    });

    test('stops descendants before publishing a successful installation', async () => {
        const s = setup();
        const npm = join(s.bin, 'npm');
        const installer = readFileSync(npm, 'utf8');
        writeFileSync(
            npm,
            `${installer}
(/bin/sleep 1; echo corrupted > "$prefix/node_modules/.bin/codex") &
`,
            { mode: 0o755 }
        );
        s.maintenance.start('codex', 'install');
        const installed = await s.settle();
        expect(installed).toMatchObject({ version: '1.0.0', maintenance: { state: 'done' } });
        await new Promise(resolve => setTimeout(resolve, 1200));
        expect(await Bun.file(installed.path!).text()).toContain('1.0.0');
        s.maintenance.stop();
    });

    test('does not attach a completed update to an older description', async () => {
        const s = setup();
        s.maintenance.start('codex', 'install');
        const installed = await s.settle();
        const stale = (await s.registry.list())[0]!;
        s.setLatest('1.1.0');
        s.maintenance.start('codex', 'update');
        const updated = await s.settle();
        expect(updated).toMatchObject({ version: '1.1.0', maintenance: { state: 'done' } });
        expect(s.maintenance.decorate(stale)).toMatchObject({
            version: '1.0.0',
            maintenance: { state: 'running' },
        });
        expect((await s.info()).maintenance?.state).toBe('done');
        const external = join(s.bin, 'selected-codex');
        writeFileSync(external, '#!/bin/sh\necho codex-cli 2.0.0\n', { mode: 0o755 });
        s.registry.update('codex', { path: external });
        const selected = await s.info();
        expect(selected.path).toBe(external);
        expect(selected.maintenance).toBeUndefined();
        expect(installed.path).not.toBe(updated.path);
        s.maintenance.stop();
    });

    test('reports a failed verification when a published client no longer reports its version', async () => {
        const s = setup();
        s.maintenance.start('codex', 'install');
        const installed = await s.settle();
        expect(installed.maintenance?.state).toBe('done');
        writeFileSync(installed.path!, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        s.registry.refresh();
        const unreadable = await s.info();
        expect(unreadable.maintenance?.state).toBe('failed');
        expect(unreadable.path).toBe(installed.path);
        s.maintenance.stop();
    });

    test('rechecks a discovery request invalidated while its version read is in flight', async () => {
        const s = setup();
        const external = join(s.bin, 'codex');
        writeFileSync(external, '#!/bin/sh\necho codex-cli 1.0.0\n', { mode: 0o755 });
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        let release: (version: string) => void = () => {};
        let started: () => void = () => {};
        const versionRead = new Promise<string>(resolve => {
            release = resolve;
        });
        const reading = new Promise<void>(resolve => {
            started = resolve;
        });
        let reads = 0;
        discovery.version = async () => {
            if (++reads === 1) {
                started();
                return versionRead;
            }
            return '1.1.0';
        };
        const registry = new AgentRegistry({
            discovery,
            providers: [PROVIDERS.find(p => p.spec.id === 'codex')!],
            runtime: async () => process.execPath,
        });
        const first = registry.list();
        await reading;
        registry.refresh();
        const newer = await registry.list();
        release('1.0.0');
        expect((await first)[0]?.version).toBe('1.1.0');
        expect(newer[0]?.version).toBe('1.1.0');
    });

    test('ignores a failed discovery after that read was invalidated', async () => {
        const s = setup();
        writeFileSync(join(s.bin, 'codex'), '#!/bin/sh\necho codex-cli 1.0.0\n', { mode: 0o755 });
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        let fail: (error: Error) => void = () => {};
        let started: () => void = () => {};
        const versionRead = new Promise<string>((_, reject) => {
            fail = reject;
        });
        const reading = new Promise<void>(resolve => {
            started = resolve;
        });
        let reads = 0;
        discovery.version = async () => {
            if (++reads === 1) {
                started();
                return versionRead;
            }
            return '1.1.0';
        };
        const registry = new AgentRegistry({
            discovery,
            providers: [PROVIDERS.find(p => p.spec.id === 'codex')!],
            runtime: async () => process.execPath,
        });
        const first = registry.list();
        await reading;
        registry.refresh();
        expect((await registry.list())[0]?.version).toBe('1.1.0');
        fail(new Error('stale read failed'));
        expect((await first)[0]?.version).toBe('1.1.0');
    });

    test('refuses to update an externally installed client whose CLI has no updater', async () => {
        const s = setup();
        const provider = { ...PROVIDERS.find(candidate => candidate.spec.id === 'codex')!, updater: undefined };
        const registry = new AgentRegistry({
            dataDir: join(s.dir, 'data'),
            discovery: new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] }),
            runtime: async () => process.execPath,
            providers: [provider],
        });
        const maintenance = new Maintenance(registry, new Map([['codex', provider]]), join(s.dir, 'data'), () => {});
        const marker = join(s.dir, 'ran');
        writeFileSync(
            join(s.bin, 'codex'),
            `#!/bin/sh\necho codex-cli 1.0.0\n[ "$1" = update ] && echo ran > "${marker}"\nexit 0\n`,
            { mode: 0o755 }
        );
        maintenance.start('codex', 'update');
        let result = maintenance.decorate((await registry.list())[0]!);
        for (let i = 0; i < 200 && result.maintenance?.state === 'running'; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
            result = maintenance.decorate((await registry.list())[0]!);
        }
        expect(result.maintenance?.state).toBe('failed');
        expect(result.canUpdate).toBeUndefined();
        expect(result.path).toBe(join(s.bin, 'codex'));
        expect(existsSync(marker)).toBe(false);
        maintenance.stop();
    });

    test('refuses a downgrade of a managed client', async () => {
        const s = setup();
        s.setLatest('1.1.0');
        s.maintenance.start('codex', 'install');
        const installed = await s.settle();
        expect(installed.maintenance?.state).toBe('done');
        s.setLatest('1.0.0');
        s.maintenance.start('codex', 'update');
        const result = await s.settle();
        expect(result.maintenance?.state).toBe('failed');
        expect(result.path).toBe(installed.path);
        expect(result.version).toBe('1.1.0');
        s.maintenance.stop();
    });

    test('refuses a managed install when a dependency requires a lifecycle hook', async () => {
        const s = setup();
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v22.22.1\n', { mode: 0o755 });
        writeFileSync(
            join(s.bin, 'npm'),
            `#!/bin/sh
prefix="$3"
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@github/copilot" "$prefix/node_modules/dep"
printf '#!/bin/sh\necho 1.0.0\n' > "$prefix/node_modules/.bin/copilot"
/bin/chmod +x "$prefix/node_modules/.bin/copilot"
printf '{"name":"copilot","version":"1.0.0"}' > "$prefix/node_modules/@github/copilot/package.json"
printf '{"name":"dep","version":"1.0.0","scripts":{"postinstall":"node setup.js"}}' > "$prefix/node_modules/dep/package.json"
`,
            { mode: 0o755 }
        );
        const original = PROVIDERS.find(provider => provider.spec.id === 'copilot')!;
        const provider = { ...original, latestRelease: async () => '1.0.0' };
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        const dataDir = join(s.dir, 'copilot-data');
        const registry = new AgentRegistry({ dataDir, discovery, providers: [provider] });
        const maintenance = new Maintenance(registry, new Map([['copilot', provider]]), dataDir, () => {});
        maintenance.start('copilot', 'install');
        let result = maintenance.decorate((await registry.list())[0]!);
        for (let i = 0; i < 200 && result.maintenance?.state === 'running'; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
            result = maintenance.decorate((await registry.list())[0]!);
        }
        expect(result.maintenance).toMatchObject({
            state: 'failed',
            message: expect.stringContaining('unsupported setup step'),
        });
        expect(result.path).toBeUndefined();
        maintenance.stop();
    });

    test('updates a managed Pi on the verified major line while retaining the old version', async () => {
        const s = setup();
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v22.22.1\n', { mode: 0o755 });
        writeFileSync(
            join(s.bin, 'npm'),
            `#!/bin/sh
prefix="$3"
for arg in "$@"; do version="\${arg##*@}"; done
/bin/mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho %s\\n' "$version" > "$prefix/node_modules/.bin/pi"
/bin/chmod +x "$prefix/node_modules/.bin/pi"
`,
            { mode: 0o755 }
        );
        const original = PROVIDERS.find(provider => provider.spec.id === 'pi')!;
        let latest = '1.7.0';
        const provider = { ...original, latestRelease: async () => latest };
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        const registry = new AgentRegistry({ dataDir: join(s.dir, 'pi-data'), discovery, providers: [provider] });
        const maintenance = new Maintenance(registry, new Map([['pi', provider]]), join(s.dir, 'pi-data'), () => {});
        const settle = async () => {
            for (let attempt = 0; attempt < 200; attempt++) {
                const info = maintenance.decorate((await registry.list())[0]!);
                if (info.maintenance?.state !== 'running') return info;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error('Maintenance did not finish');
        };
        maintenance.start('pi', 'install');
        const first = await settle();
        expect(first.version).toBe('1.7.0');
        latest = '1.8.0';
        maintenance.start('pi', 'update');
        const second = await settle();
        expect(second).toMatchObject({ maintenance: { state: 'done', action: 'update' }, version: '1.8.0' });
        expect(second.path).not.toBe(first.path);
        expect(Bun.file(first.path!).size).toBeGreaterThan(0);
        maintenance.stop();
    });

    test('goes for a Node.js of its own when the selected one is below the minimum of Pi, and says what that lacks', async () => {
        const s = setup();
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v22.16.0\n', { mode: 0o755 });
        const original = PROVIDERS.find(provider => provider.spec.id === 'pi')!;
        const provider = { ...original, latestRelease: async () => '1.7.0' };
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        const registry = new AgentRegistry({ dataDir: join(s.dir, 'pi-data'), discovery, providers: [provider] });
        const maintenance = new Maintenance(registry, new Map([['pi', provider]]), join(s.dir, 'pi-data'), () => {});
        maintenance.start('pi', 'install');
        for (let attempt = 0; attempt < 200; attempt++) {
            const result = maintenance.decorate((await registry.list())[0]!);
            if (result.maintenance?.state === 'failed') {
                expect(result.maintenance.message).toBe('Install tar in the selected environment, then try again');
                expect(result.path).toBeUndefined();
                maintenance.stop();
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Maintenance did not finish');
    });

    test('rejects concurrent maintenance for the same client', () => {
        const s = setup();
        s.maintenance.start('codex', 'install');
        expect(() => s.maintenance.start('codex', 'install')).toThrow();
        s.maintenance.stop();
    });

    test('installs OpenCode 2 from its own package, runs its setup and keeps its update on version 2', async () => {
        const s = setup();
        const original = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        const versions: (string | undefined)[] = [];
        let latest = '2.0.0';
        const provider = {
            ...original,
            latestRelease: async (_fetch: typeof fetch, _signal: AbortSignal, installed?: string) => {
                versions.push(installed);
                return latest;
            },
        };
        const npm = join(s.bin, 'npm');
        writeFileSync(
            npm,
            `#!/bin/sh
prefix="$3"
for arg in "$@"; do version="\${arg##*@}"; done
/bin/mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@opencode/cli"
printf '%s\\n' "$@" > "$prefix/npm-args"
printf '#!/bin/sh\\nprintf "opencode %s\\\\n"\\n' "$version" > "$prefix/node_modules/.bin/opencode"
/bin/chmod +x "$prefix/node_modules/.bin/opencode"
printf 'import { writeFileSync } from "node:fs"; writeFileSync("setup-ran", "yes")' > "$prefix/node_modules/@opencode/cli/postinstall.mjs"
`,
            { mode: 0o755 }
        );
        // The real installer starts Node for the provider's setup script.
        symlinkSync(process.execPath, join(s.bin, 'node'));
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        const registry = new AgentRegistry({ dataDir: join(s.dir, 'open-data'), discovery, providers: [provider] });
        const maintenance = new Maintenance(
            registry,
            new Map([['opencode', provider]]),
            join(s.dir, 'open-data'),
            () => {}
        );
        const wait = async () => {
            for (let i = 0; i < 200; i++) {
                const info = maintenance.decorate((await registry.list())[0]!);
                if (info.maintenance?.state !== 'running') return info;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error('Maintenance did not finish');
        };
        maintenance.start('opencode', 'install');
        const first = await wait();
        expect(first.maintenance?.state).toBe('done');
        expect(first.version).toBe('2.0.0');
        const resolved = await registry.resolve('opencode');
        expect(resolved.ok && resolved.agent.env.OPENCODE_DISABLE_AUTOUPDATE).toBe('true');
        expect(await Bun.file(join(first.path!, '../../@opencode/cli/setup-ran')).text()).toBe('yes');
        expect(await Bun.file(join(first.path!, '../../../npm-args')).text()).toContain('@opencode/cli@2.0.0');
        latest = '2.1.0';
        maintenance.start('opencode', 'update');
        const second = await wait();
        expect(second.maintenance?.state).toBe('done');
        expect(second.version).toBe('2.1.0');
        expect(versions).toEqual(['2.0.0', '2.0.0']);
        maintenance.stop();
    });

    test('refuses to update a managed OpenCode 1 executable across to the 2.x line', async () => {
        const s = setup();
        const original = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        const provider = { ...original, latestRelease: async () => '2.1.0' };
        const root = join(s.dir, 'open-data', 'provider-clients', 'opencode');
        const versionDir = '11111111-1111-4111-8111-111111111111';
        const bin = join(root, versionDir, 'node_modules', '.bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(root, 'current'), versionDir);
        writeFileSync(join(bin, 'opencode'), '#!/bin/sh\necho 1.19.6\n', { mode: 0o755 });
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        const registry = new AgentRegistry({ dataDir: join(s.dir, 'open-data'), discovery, providers: [provider] });
        const maintenance = new Maintenance(
            registry,
            new Map([['opencode', provider]]),
            join(s.dir, 'open-data'),
            () => {}
        );
        const before = maintenance.decorate((await registry.list())[0]!);
        expect(before.canUpdate).toBeUndefined();
        maintenance.start('opencode', 'update');
        await new Promise(resolve => setTimeout(resolve, 10));
        const after = maintenance.decorate((await registry.list())[0]!);
        expect(after.maintenance?.state).toBe('failed');
        expect(after.path).toBe(before.path);
        maintenance.stop();
    });

    test('disables self-updates only for a Clowdy-managed Claude executable', async () => {
        const s = setup();
        const provider = PROVIDERS.find(candidate => candidate.spec.id === 'claude')!;
        const root = join(s.dir, 'claude-data', 'provider-clients', 'claude');
        const versionDir = '11111111-1111-4111-8111-111111111111';
        const bin = join(root, versionDir, 'node_modules', '.bin');
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(root, 'current'), versionDir);
        writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
        const discovery = new Discovery({ env: { PATH: `${s.bin}:/bin` }, loginPath: async () => '', installDirs: [] });
        const registry = new AgentRegistry({
            dataDir: join(s.dir, 'claude-data'),
            discovery,
            runtime: async () => process.execPath,
            providers: [provider],
        });
        const managed = await registry.resolve('claude');
        expect(managed.ok && managed.agent.env.DISABLE_UPDATES).toBe('1');
        const external = join(s.bin, 'claude');
        writeFileSync(external, '#!/bin/sh\necho 2.1.0\n', { mode: 0o755 });
        registry.refresh();
        const selected = await registry.resolve('claude');
        expect(selected.ok && selected.agent.env.DISABLE_UPDATES).toBeUndefined();
    });

    test('offers the OpenCode 2 install although OpenCode settings or data already exist', async () => {
        const s = setup();
        const keys = [
            'HOME',
            'XDG_CONFIG_HOME',
            'XDG_DATA_HOME',
            'XDG_STATE_HOME',
            'OPENCODE_CONFIG',
            'OPENCODE_CONFIG_DIR',
            'OPENCODE_CONFIG_CONTENT',
            'OPENCODE_TUI_CONFIG',
        ];
        const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
        try {
            for (const key of keys) delete process.env[key];
            process.env.HOME = s.dir;
            process.env.XDG_CONFIG_HOME = join(s.dir, 'config');
            process.env.XDG_DATA_HOME = join(s.dir, 'data-home');
            process.env.XDG_STATE_HOME = join(s.dir, 'state-home');
            mkdirSync(join(s.dir, 'config', 'opencode'), { recursive: true });
            mkdirSync(join(s.dir, 'data-home', 'opencode'), { recursive: true });
            process.env.OPENCODE_CONFIG_CONTENT = '{}';
            const provider = PROVIDERS.find(candidate => candidate.spec.id === 'opencode')!;
            const maintenance = new Maintenance(
                s.registry,
                new Map([['opencode', provider]]),
                join(s.dir, 'data'),
                () => {}
            );
            const info = {
                id: 'opencode',
                name: 'OpenCode',
                custom: false,
                enabled: true,
                status: 'missing' as const,
                launch: 'opencode',
                installGuide: 'https://opencode.ai/docs/',
            };
            const offered = maintenance.decorate(info);
            expect(offered.canInstall).toBe(true);
            expect(offered.installLabel).toBe('Install OpenCode');
            expect(offered.maintenanceUnavailable).toBeUndefined();
            expect(provider.managedNpm?.unavailable).toBeUndefined();
            maintenance.stop();
        } finally {
            for (const key of keys) {
                const value = original[key];
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });

    test('refuses a managed update when provider policy is unknown', async () => {
        const s = setup();
        const original = PROVIDERS.find(provider => provider.spec.id === 'claude')!;
        const provider = { ...original, latestRelease: async () => '2.0.0' };
        const maintenance = new Maintenance(s.registry, new Map([['claude', provider]]), join(s.dir, 'data'), () => {});
        maintenance.start('claude', 'update');
        await new Promise(resolve => setTimeout(resolve, 10));
        const result = maintenance.decorate({
            id: 'claude',
            name: 'Claude',
            custom: false,
            enabled: true,
            status: 'missing',
            launch: 'claude',
        });
        expect(result.maintenance?.state).toBe('failed');
        if (result.maintenance?.state === 'failed') expect(result.maintenance.message).toContain('policy');
        maintenance.stop();
    });

    test('does not publish an executable reporting a prerelease version', async () => {
        const s = setup();
        writeFileSync(
            join(s.bin, 'npm'),
            `#!/bin/sh
prefix="$3"
/bin/mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho codex-cli 1.0.0-alpha.1\\n' > "$prefix/node_modules/.bin/codex"
/bin/chmod +x "$prefix/node_modules/.bin/codex"
`,
            { mode: 0o755 }
        );
        s.maintenance.start('codex', 'install');
        const result = await s.settle();
        expect(result.maintenance?.state).toBe('failed');
        expect(result.path).toBeUndefined();
        s.maintenance.stop();
    });
});
