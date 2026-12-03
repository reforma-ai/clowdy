import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ToolBridge } from '../src/engine/acp/bridge';
import { Discovery } from '../src/engine/acp/discovery';
import { AcpEngine } from '../src/engine/acp/engine';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { kimi } from '../src/providers/kimi';
import { Maintenance } from '../src/providers/maintenance';
import { ProvidersService } from '../src/providers/service';
import { updateCommand } from '../src/providers/updater';
import { collect, textOf } from './acp-helpers';

import type { PermissionPresetId } from '@clowdy/protocol';
import type { Provider } from '../src/providers/types';

const FIXTURE = new URL('./fake-agent-cli.ts', import.meta.url).pathname;

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake `kimi` on a search path of its own, with its state folder (`fake-agent-cli.ts` says what is in it). */
function setup(version = '2.8.1') {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-kimi-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    const state = join(dir, 'state');
    mkdirSync(bin);
    mkdirSync(state);
    writeFileSync(join(state, 'version'), version);
    const program = join(bin, 'kimi');
    writeFileSync(program, `#!/bin/sh\nFAKE_CLI_STATE='${state}' exec '${process.execPath}' '${FIXTURE}' kimi "$@"\n`, {
        mode: 0o755,
    });
    const discovery = new Discovery({ env: { PATH: `${bin}:/bin` }, loginPath: async () => '', installDirs: [] });
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery,
        runtime: async () => process.execPath,
        providers: [kimi],
    });

    return {
        dir,
        bin,
        state,
        program,
        registry,
        log: () => readFileSync(join(state, 'log'), 'utf8').trim().split('\n'),
        signIn: () => writeFileSync(join(state, 'signed-in'), ''),
    };
}

describe('Kimi Code as a provider', () => {
    test('is registered after Cursor, starts `kimi acp` and names `kimi login` as the sign-in', async () => {
        expect(PROVIDERS.map(provider => provider.spec.id).slice(0, 4)).toEqual(['claude', 'codex', 'cursor', 'kimi']);
        expect(kimi.spec).toMatchObject({
            id: 'kimi',
            name: 'Kimi Code',
            programs: ['kimi'],
            launch: { kind: 'binary', args: ['acp'] },
            login: 'kimi login',
        });

        const s = setup();
        const info = (await s.registry.list())[0]!;

        expect(info).toMatchObject({
            id: 'kimi',
            status: 'ready',
            version: '2.8.1',
            path: s.program,
            login: 'kimi login',
        });

        const resolved = await s.registry.resolve('kimi');

        expect(resolved).toMatchObject({ ok: true, agent: { command: s.program, args: ['acp'] } });
    });

    test('a person who has not signed in gets the sign-in command, not the raw -32000', async () => {
        const s = setup();
        const engine = new AcpEngine('kimi', { registry: s.registry, bridge: new ToolBridge() });
        const session = engine.start({ cwd: s.dir, prompt: 'hello', tools: [], signal: new AbortController().signal });
        const events = await collect(session);

        expect(events.at(-1)).toMatchObject({
            type: 'error',
            code: 'not_logged_in',
            message: 'Kimi Code is not signed in. Run `kimi login` in a terminal, then start again.',
        });
        expect(s.log()).toContain('kimi acp');
    });

    test.each([
        // The person's own configuration can start Kimi on any mode: `ask` has to put it back on `default`.
        ['ask', 'yolo', 'default', 'ask'],
        ['auto', 'default', 'yolo', 'ask'],
        ['full', 'default', 'auto', 'allow'],
    ] as const)(
        'the %s preset moves a signed-in session from `%s` to the mode `%s` and answers requests with `%s`',
        async (preset, start, mode, answer) => {
            const s = setup();

            s.signIn();
            writeFileSync(join(s.state, 'start-mode'), start);
            s.registry.update('kimi', { permission: preset as PermissionPresetId });

            const resolved = await s.registry.resolve('kimi');

            expect(resolved.ok && resolved.agent.permission).toMatchObject({ preset, mode, answer });

            const engine = new AcpEngine('kimi', { registry: s.registry, bridge: new ToolBridge() });
            const session = engine.start({
                cwd: s.dir,
                prompt: 'hello',
                tools: [],
                signal: new AbortController().signal,
            });
            const events = await collect(session);

            await session.close();
            expect(events.at(-1)).toMatchObject({ type: 'done' });
            expect(textOf(events)).toContain(`answers in ${mode}`);
            expect(s.log().filter(line => line.startsWith('set '))).toEqual([`set mode=${mode}`]);
        }
    );

    test('sets nothing when the session is on the mode of the preset already', async () => {
        const s = setup();

        s.signIn();
        writeFileSync(join(s.state, 'start-mode'), 'yolo');

        const engine = new AcpEngine('kimi', { registry: s.registry, bridge: new ToolBridge() });
        const events = await collect(
            engine.start({ cwd: s.dir, prompt: 'hello', tools: [], signal: new AbortController().signal })
        );

        expect(events.at(-1)).toMatchObject({ type: 'done' });
        expect(s.log().filter(line => line.startsWith('set '))).toEqual([]);
    });

    test('offers `auto` as the preset it starts on, with the three presets in the order of the menu', async () => {
        expect(kimi.permissions?.presets.map(preset => preset.id)).toEqual(['ask', 'auto', 'full']);
        expect(kimi.permissions?.default).toBe('auto');
        // The mode of the middle preset is not left to a guess: a CLI that no longer offers it fails the start instead of running on another mode.
        expect(kimi.permissions?.apply('ask')).toMatchObject({ mode: 'default', strictMode: true });
        expect(kimi.permissions?.apply('auto')).toMatchObject({ mode: 'yolo', strictMode: true });
        expect(kimi.permissions?.apply('full')).toEqual({ mode: 'auto', answer: 'allow' });
    });
});

describe('Kimi Code sign-in', () => {
    function serviceFor(s: ReturnType<typeof setup>) {
        const info = {
            id: 'kimi',
            name: 'Kimi Code',
            custom: false,
            enabled: true,
            status: 'ready',
            launch: 'kimi acp',
        } as const;

        return {
            info,
            service: new ProvidersService({
                registry: s.registry,
                providers: [kimi],
                announce: () => {},
                cwd: s.dir,
                home: s.dir,
            }),
        };
    }

    async function until(check: () => boolean) {
        for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(20);
    }

    test('runs `kimi login`, passes on the link and the code, and ends when the program says it is signed in', async () => {
        const s = setup();
        const { info, service } = serviceFor(s);
        const agent = () => service.decorate([info])[0]!;

        try {
            expect(agent().canSignIn).toBe(true);
            service.signIn('kimi');
            await until(() => agent().signInSession?.step === 'done');
            expect(agent().signInSession).toMatchObject({
                step: 'done',
                url: 'https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH',
                code: 'ABCD-EFGH',
            });
            expect(s.log()).toContain('kimi login');
        } finally {
            service.stop();
        }
    });

    test('shows the vendor`s own words when the sign-in fails, and cancelling stops the program', async () => {
        const s = setup();
        const { info, service } = serviceFor(s);
        const agent = () => service.decorate([info])[0]!;

        try {
            writeFileSync(join(s.state, 'login-outcome'), 'fail');
            service.signIn('kimi');
            await until(() => agent().signInSession?.step === 'failed');
            expect(agent().signInSession).toMatchObject({ step: 'failed', message: 'Login failed: the code expired' });

            writeFileSync(join(s.state, 'login-outcome'), 'hang');
            service.signIn('kimi');
            await until(() => agent().signInSession?.step === 'waiting' && !!agent().signInSession?.code);
            service.cancelSignIn('kimi');
            await until(() => agent().signInSession?.step === 'cancelled');
            expect(agent().signInSession?.step).toBe('cancelled');
        } finally {
            service.stop();
        }
    });

    test('has no reading of who is signed in: the card says so instead of guessing from a file', () => {
        // `kimi` has no `status` or `whoami`, and `kimi provider list --json` prints the raw config, API keys included (2.8.1).
        expect(kimi.read).toBeUndefined();
        expect(kimi.models).toBeUndefined();
    });
});

describe('Kimi Code update and install', () => {
    function maintained(s: ReturnType<typeof setup>, provider: Provider = kimi) {
        const maintenance = new Maintenance(s.registry, new Map([['kimi', provider]]), join(s.dir, 'data'), () => {});
        const info = async () => maintenance.decorate((await s.registry.list())[0]!);
        const settle = async () => {
            for (let attempt = 0; attempt < 300; attempt++) {
                const result = await info();

                if (result.maintenance?.state !== 'running') return result;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error('Maintenance did not finish');
        };

        return { maintenance, info, settle };
    }

    test('updates a copy the person installed with `kimi update --yes`, which a program with no terminal needs to install', async () => {
        const s = setup('2.8.1');
        const { maintenance, info, settle } = maintained(s);

        expect(updateCommand(kimi)).toBe('kimi update --yes');
        expect(await info()).toMatchObject({ version: '2.8.1', canUpdate: true, updateCommand: 'kimi update --yes' });

        writeFileSync(join(s.state, 'next-version'), '2.9.0');
        maintenance.start('kimi', 'update');

        const done = await settle();

        expect(done.version).toBe('2.9.0');
        expect(done.maintenance).toEqual({ state: 'done', action: 'update', message: 'Updated from 2.8.1 to 2.9.0' });
        expect(s.log()).toContain('kimi update --yes');
        maintenance.stop();
    });

    test('says what the CLI said when it has nothing newer', async () => {
        const s = setup('2.8.1');
        const { maintenance, settle } = maintained(s);

        maintenance.start('kimi', 'update');
        expect((await settle()).maintenance).toEqual({
            state: 'done',
            action: 'update',
            message: 'Kimi Code is already up to date (v2.8.1).',
        });
        maintenance.stop();
    });

    test('reads the newest release from npm`s `latest`', async () => {
        const asked: string[] = [];
        const fetcher = (async (url: string) => {
            asked.push(url);

            return Response.json({ name: '@moonshot-ai/kimi-code', version: '2.8.1' });
        }) as unknown as typeof fetch;

        expect(await kimi.latestRelease!(fetcher, new AbortController().signal)).toBe('2.8.1');
        expect(asked).toEqual(['https://registry.npmjs.org/@moonshot-ai%2fkimi-code/latest']);
        await expect(
            kimi.latestRelease!(
                (async () => new Response('', { status: 503 })) as unknown as typeof fetch,
                new AbortController().signal
            )
        ).rejects.toThrow('Cannot read the Kimi Code release');
        await expect(
            kimi.latestRelease!(
                (async () => Response.json({})) as unknown as typeof fetch,
                new AbortController().signal
            )
        ).rejects.toThrow('Invalid Kimi Code release');
    });

    describe('a managed copy from npm', () => {
        /** A machine with no `kimi`, a fake `npm` that lays down a `kimi` of the version it was asked for, and a fake `node` of the version given. */
        function bare(nodeVersion: string) {
            const dir = mkdtempSync(join(tmpdir(), 'clowdy-kimi-npm-'));
            dirs.push(dir);
            const bin = join(dir, 'bin');
            mkdirSync(bin);
            writeFileSync(join(bin, 'node'), `#!/bin/sh\necho v${nodeVersion}\n`, { mode: 0o755 });
            writeFileSync(
                join(bin, 'npm'),
                `#!/bin/sh
echo "$@" >> '${join(dir, 'npm.log')}'
prefix="$3"
for arg in "$@"; do version="\${arg##*@}"; done
/bin/mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho "%s"\\n' "$version" > "$prefix/node_modules/.bin/kimi"
/bin/chmod +x "$prefix/node_modules/.bin/kimi"
`,
                { mode: 0o755 }
            );
            const provider = { ...kimi, latestRelease: async () => '2.8.1' };
            const registry = new AgentRegistry({
                dataDir: join(dir, 'data'),
                discovery: new Discovery({ env: { PATH: `${bin}:/bin` }, loginPath: async () => '', installDirs: [] }),
                runtime: async () => process.execPath,
                providers: [provider],
            });
            const maintenance = new Maintenance(registry, new Map([['kimi', provider]]), join(dir, 'data'), () => {});
            const info = async () => maintenance.decorate((await registry.list())[0]!);
            const settle = async () => {
                for (let attempt = 0; attempt < 300; attempt++) {
                    const result = await info();

                    if (result.maintenance?.state !== 'running') return result;
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                throw new Error('Maintenance did not finish');
            };

            return { dir, maintenance, info, settle, npmLog: () => readFileSync(join(dir, 'npm.log'), 'utf8').trim() };
        }

        test('is installed without running the package`s scripts, and without a vendor script', async () => {
            const s = bare('22.19.0');

            expect(await s.info()).toMatchObject({ status: 'missing', canInstall: true });
            expect(kimi.installer).toBeUndefined();
            s.maintenance.start('kimi', 'install');

            const done = await s.settle();

            expect(done).toMatchObject({
                status: 'ready',
                version: '2.8.1',
                maintenance: { state: 'done', action: 'install' },
            });
            expect(s.npmLog()).toContain('--ignore-scripts @moonshot-ai/kimi-code@2.8.1');
            expect(done.path).toContain(join('provider-clients', 'kimi'));
            s.maintenance.stop();
        });

        test('is refused on a Node older than the 22.19 the package asks for', async () => {
            const s = bare('22.16.0');

            s.maintenance.start('kimi', 'install');

            const failed = await s.settle();

            expect(failed.maintenance).toMatchObject({
                state: 'failed',
                message: 'Install Node.js 22.19.0 or newer in the selected environment',
            });
            expect(existsSync(join(s.dir, 'npm.log'))).toBe(false);
            s.maintenance.stop();
        });
    });
});
