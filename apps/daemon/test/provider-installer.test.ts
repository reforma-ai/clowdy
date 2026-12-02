import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { Maintenance } from '../src/providers/maintenance';
import { installCommand } from '../src/providers/updater';

import type { Provider } from '../src/providers/types';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const URL = 'https://vendor.example/install.sh';

/**
 * A vendor whose installer is `script`, served by a fake `fetch`: nothing here goes to the network and no real installer runs. The program the installer makes lands in
 * `bin`, which is on the fake search path.
 */
function setup(
    id: string,
    script: (bin: string) => string,
    options: { response?: (url: string) => Response; shell?: 'bash' | 'sh'; args?: string[] } = {}
) {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-installer-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const original = PROVIDERS.find(provider => provider.spec.id === id)!;
    const provider: Provider = {
        ...original,
        installer: { url: URL, shell: options.shell ?? 'sh', ...(options.args && { args: options.args }) },
    };
    const requested: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return options.response?.(String(input)) ?? new Response(script(bin));
    }) as unknown as typeof fetch;
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery: new Discovery({ env: { PATH: `${bin}:/bin:/usr/bin` }, loginPath: async () => '', installDirs: [] }),
        runtime: async () => process.execPath,
        providers: [provider],
    });
    const announced: AgentMessage[] = [];
    const maintenance = new Maintenance(
        registry,
        new Map([[id, provider]]),
        join(dir, 'data'),
        () => announced.push(1),
        undefined,
        fetcher
    );
    const info = async () => maintenance.decorate((await registry.list())[0]!);
    const settle = async () => {
        for (let attempt = 0; attempt < 500; attempt++) {
            const result = await info();
            if (result.maintenance?.state !== 'running') return result;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Maintenance did not finish');
    };
    return { dir, bin, registry, maintenance, info, settle, requested, provider };
}
type AgentMessage = 1;

/** An installer that makes a program `name` printing `version`. */
const makes = (name: string, version: string) => (bin: string) =>
    `#!/bin/sh
echo "Downloading ${name}"
printf '#!/bin/sh\\necho "${version} (fake)"\\n' > "${bin}/${name}"
chmod +x "${bin}/${name}"
echo "Installed ${name} to ${bin}"
`;

describe('install with the vendor`s own installer', () => {
    test('installs a missing client by one press, shows the command, and reads the version afterwards', async () => {
        const s = setup('antigravity', makes('agy', '1.2.3'));
        const before = await s.info();
        expect(before).toMatchObject({
            canInstall: true,
            installCommand: `curl -fsSL ${URL} | sh`,
            status: 'missing',
        });
        s.maintenance.start('antigravity', 'install');
        expect((await s.info()).maintenance).toMatchObject({ state: 'running', action: 'install' });
        const done = await s.settle();
        expect(s.requested).toEqual([URL]);
        expect(done.maintenance).toEqual({ state: 'done', action: 'install', message: 'Installed 1.2.3' });
        expect(done).toMatchObject({ status: 'ready', version: '1.2.3', path: join(s.bin, 'agy') });
        // Once it is there the CLI's own updater is what updates it.
        expect(done.canInstall).toBeUndefined();
        s.maintenance.stop();
    });

    test('shows what the installer printed while it runs', async () => {
        const s = setup(
            'antigravity',
            bin => `#!/bin/sh
echo "Fetching the binary"
sleep 0.4
echo "Unpacking"
sleep 0.4
printf '#!/bin/sh\\necho 1.0.0\\n' > "${bin}/agy"
chmod +x "${bin}/agy"
`
        );
        s.maintenance.start('antigravity', 'install');
        const seen = new Set<string>();
        for (let attempt = 0; attempt < 500; attempt++) {
            const info = await s.info();
            if (info.maintenance?.state === 'running' && info.maintenance.message) seen.add(info.maintenance.message);
            if (info.maintenance?.state !== 'running') break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect([...seen][0]).toBe('Fetching the binary');
        expect((await s.settle()).maintenance?.state).toBe('done');
        s.maintenance.stop();
    });

    test('fails with the installer`s own last lines when it exits with an error, and leaves nothing installed', async () => {
        const s = setup(
            'antigravity',
            () => `#!/bin/sh
echo "Downloading" >&2
echo "Fatal: Unsupported architecture: riscv" >&2
exit 3
`
        );
        s.maintenance.start('antigravity', 'install');
        const failed = await s.settle();
        expect(failed.maintenance).toEqual({
            state: 'failed',
            action: 'install',
            message: 'Downloading Fatal: Unsupported architecture: riscv',
        });
        expect(failed.path).toBeUndefined();
        expect(failed.canInstall).toBe(true);
        s.maintenance.stop();
    });

    test('is a failure when the installer finishes but the program is not where discovery looks', async () => {
        const s = setup('antigravity', () => '#!/bin/sh\necho "Installed to /nowhere/agy"\n');
        s.maintenance.start('antigravity', 'install');
        const failed = await s.settle();
        expect(failed.maintenance?.state).toBe('failed');
        expect(failed.maintenance?.state === 'failed' && failed.maintenance.message).toBe(
            'The installer finished, but agy was not found: Installed to /nowhere/agy'
        );
        s.maintenance.stop();
    });

    test('passes the vendor`s arguments after the script, and runs it from a folder of its own that is gone afterwards', async () => {
        const seen = join(tmpdir(), `clowdy-installer-seen-${process.pid}`);
        dirs.push(seen);
        const s = setup(
            'hermes',
            bin => `#!/bin/sh
echo "args=$* script=$0 cwd=$(pwd) key=\${ANTHROPIC_API_KEY:-none}" > "${seen}"
printf '#!/bin/sh\\necho 0.9.0\\n' > "${bin}/hermes"
chmod +x "${bin}/hermes"
`,
            { args: ['--non-interactive'] }
        );
        expect((await s.info()).installCommand).toBe(`curl -fsSL ${URL} | sh -s -- --non-interactive`);
        s.maintenance.start('hermes', 'install');
        expect((await s.settle()).maintenance?.state).toBe('done');
        const text = readFileSync(seen, 'utf8');
        expect(text).toContain('args=--non-interactive');
        const script = /script=(\S+)/.exec(text)![1]!;
        expect(script.startsWith(tmpdir())).toBe(true);
        expect(existsSync(script)).toBe(false);
        expect(existsSync(join(script, '..'))).toBe(false);
        // `pwd` names the folder by its real path, which is under `/private` on macOS.
        expect(text.replace('/private', '')).toContain(`cwd=${join(script, '..')}`);
        s.maintenance.stop();
    });

    test('does not hand the daemon`s provider keys to the installer', async () => {
        const seen = join(tmpdir(), `clowdy-installer-keys-${process.pid}`);
        dirs.push(seen);
        const s = setup(
            'claude',
            bin => `#!/bin/sh
echo "key=\${ANTHROPIC_API_KEY:-none}" > "${seen}"
printf '#!/bin/sh\\necho 2.1.0\\n' > "${bin}/claude"
chmod +x "${bin}/claude"
`,
            { shell: 'bash' }
        );
        const original = process.env.ANTHROPIC_API_KEY;
        process.env.ANTHROPIC_API_KEY = 'sk-test-secret';
        try {
            s.maintenance.start('claude', 'install');
            expect((await s.settle()).maintenance?.state).toBe('done');
        } finally {
            if (original === undefined) delete process.env.ANTHROPIC_API_KEY;
            else process.env.ANTHROPIC_API_KEY = original;
        }
        expect(readFileSync(seen, 'utf8').trim()).toBe('key=none');
        s.maintenance.stop();
    });

    test.each([
        ['a missing address', () => new Response('Not found', { status: 404 }), 'HTTP 404'],
        ['a web page instead of a script', () => new Response('<html>hi</html>'), 'did not return a script'],
        [
            'an installer that is far too large',
            () => new Response(`#!/bin/sh\n${'#'.repeat(3 * 1024 * 1024)}`),
            'larger than an installer should be',
        ],
    ])('refuses %s and runs nothing', async (_name, response, message) => {
        const marker = join(tmpdir(), `clowdy-installer-ran-${process.pid}`);
        dirs.push(marker);
        const s = setup('antigravity', () => '', { response });
        s.maintenance.start('antigravity', 'install');
        const failed = await s.settle();
        expect(failed.maintenance?.state === 'failed' && failed.maintenance.message).toContain(message);
        expect(existsSync(marker)).toBe(false);
        expect(failed.path).toBeUndefined();
        s.maintenance.stop();
    });

    test('refuses an installer that was redirected away from https', async () => {
        const response = () => {
            const redirected = new Response('#!/bin/sh\necho hi\n');
            Object.defineProperty(redirected, 'url', { value: 'http://vendor.example/install.sh' });
            return redirected;
        };
        const s = setup('antigravity', () => '', { response });
        s.maintenance.start('antigravity', 'install');
        const failed = await s.settle();
        expect(failed.maintenance?.state === 'failed' && failed.maintenance.message).toContain('not https');
        s.maintenance.stop();
    });

    test('is not offered for a client that is there, one the person chose by hand, or one with no installer', async () => {
        const s = setup('antigravity', makes('agy', '1.0.0'));
        s.maintenance.start('antigravity', 'install');
        await s.settle();
        expect((await s.info()).canInstall).toBeUndefined();
        s.maintenance.start('antigravity', 'install');
        expect((await s.settle()).maintenance).toMatchObject({
            state: 'failed',
            message: expect.stringContaining('already'),
        });

        const codex = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        expect(codex.installer).toBeUndefined();
        const registry = new AgentRegistry({
            discovery: new Discovery({ env: { PATH: '/bin' }, loginPath: async () => '', installDirs: [] }),
            providers: [codex],
        });
        const maintenance = new Maintenance(registry, new Map([['opencode', codex]]), undefined, () => {});
        expect(() => maintenance.start('opencode', 'install')).toThrow();
        maintenance.stop();
        s.maintenance.stop();
    });

    test('stopping the daemon ends a running installer', async () => {
        const pidFile = join(tmpdir(), `clowdy-installer-pid-${process.pid}`);
        dirs.push(pidFile);
        const s = setup(
            'antigravity',
            () => `#!/bin/sh
echo $$ > "${pidFile}"
exec /bin/sleep 30
`
        );
        s.maintenance.start('antigravity', 'install');
        for (let i = 0; i < 300 && !existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 10));
        const pid = Number(readFileSync(pidFile, 'utf8'));
        s.maintenance.stop();
        for (let i = 0; i < 300; i++) {
            try {
                process.kill(pid, 0);
            } catch {
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('The installer was still running after the daemon stopped');
    });
});

describe('which way a client is installed', () => {
    const maintenance = (id: string) => {
        const provider = PROVIDERS.find(candidate => candidate.spec.id === id)!;
        const registry = new AgentRegistry({
            dataDir: '/tmp/clowdy-installer-data',
            discovery: new Discovery({ env: { PATH: '/nonexistent' }, loginPath: async () => '', installDirs: [] }),
            runtime: async () => process.execPath,
            providers: [provider],
        });
        return {
            provider,
            registry,
            maintenance: new Maintenance(registry, new Map([[id, provider]]), '/tmp/clowdy-installer-data', () => {}),
        };
    };

    test('Claude Code comes from the vendor`s native installer, which updates itself, and Codex from Clowdy`s own npm copy', async () => {
        const claude = maintenance('claude');
        const info = claude.maintenance.decorate((await claude.registry.list())[0]!);
        expect(info).toMatchObject({
            canInstall: true,
            installCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
        });
        expect(info.maintenanceUnavailable).toBeUndefined();

        const codex = maintenance('codex');
        const managed = codex.maintenance.decorate((await codex.registry.list())[0]!);
        expect(managed.canInstall).toBe(true);
        expect(managed.installCommand).toBeUndefined();
        claude.maintenance.stop();
        codex.maintenance.stop();
    });

    test('says the command a person would type, with the vendor`s arguments', () => {
        const hermes = PROVIDERS.find(provider => provider.spec.id === 'hermes')!;
        expect(installCommand(hermes)).toBe(
            'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --non-interactive'
        );
        expect(installCommand(PROVIDERS.find(provider => provider.spec.id === 'omp')!)).toBe(
            'curl -fsSL https://omp.sh/install | sh'
        );
        expect(installCommand(PROVIDERS.find(provider => provider.spec.id === 'codex')!)).toBeUndefined();
    });
});
