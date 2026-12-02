import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

    test('refuses to update an externally installed client', async () => {
        const s = setup();
        writeFileSync(join(s.bin, 'codex'), '#!/bin/sh\necho codex-cli 1.0.0\n', { mode: 0o755 });
        s.maintenance.start('codex', 'update');
        const result = await s.settle();
        expect(result.maintenance?.state).toBe('failed');
        expect(result.canUpdate).toBeUndefined();
        expect(result.path).toBe(join(s.bin, 'codex'));
        s.maintenance.stop();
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

    test('rejects concurrent maintenance for the same client', () => {
        const s = setup();
        s.maintenance.start('codex', 'install');
        expect(() => s.maintenance.start('codex', 'install')).toThrow();
        s.maintenance.stop();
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
