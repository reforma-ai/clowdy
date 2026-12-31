import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { ToolBridge } from '../src/engine/acp/bridge';
import { AcpEngine } from '../src/engine/acp/engine';
import { PROVIDERS } from '../src/providers/builtin';
import { kimi } from '../src/providers/kimi';
import { ProvidersService } from '../src/providers/service';
import { updateCommand } from '../src/providers/updater';
import { collect, textOf } from './acp-helpers';
import { bareMachine, cleanUpRigs, fakeCliRig, maintenanceFor, until } from './fake-agent-cli-rig';

import type { PermissionPresetId } from '@clowdy/protocol';

afterEach(cleanUpRigs);

const setup = (version = '2.8.1') => fakeCliRig('kimi', kimi, version);

describe('Kimi Code as a provider', () => {
    test('is registered after Cursor, starts `kimi acp` and names `kimi login` as the sign-in', async () => {
        expect(PROVIDERS.map(provider => provider.spec.id).slice(0, 6)).toEqual([
            'claude',
            'codex',
            'antigravity',
            'grok',
            'cursor',
            'kimi',
        ]);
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
        expect(await s.registry.resolve('kimi')).toMatchObject({
            ok: true,
            agent: { command: s.program, args: ['acp'] },
        });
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
            s.set('start-mode', start);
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
        s.set('start-mode', 'default');
        s.registry.update('kimi', { permission: 'ask' });

        const engine = new AcpEngine('kimi', { registry: s.registry, bridge: new ToolBridge() });
        const events = await collect(
            engine.start({ cwd: s.dir, prompt: 'hello', tools: [], signal: new AbortController().signal })
        );

        expect(events.at(-1)).toMatchObject({ type: 'done' });
        expect(s.log().filter(line => line.startsWith('set '))).toEqual([]);
    });

    test('offers three presets; the modes of ask and auto are required, not guessed', () => {
        expect(kimi.permissions?.presets.map(preset => preset.id)).toEqual(['ask', 'auto', 'full']);
        // A CLI that no longer offers the mode fails the start instead of running on another one.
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
            s.set('login-outcome', 'fail');
            service.signIn('kimi');
            await until(() => agent().signInSession?.step === 'failed');
            expect(agent().signInSession).toMatchObject({ step: 'failed', message: 'Login failed: the code expired' });

            s.set('login-outcome', 'hang');
            service.signIn('kimi');
            await until(() => agent().signInSession?.step === 'waiting' && !!agent().signInSession?.code);
            service.cancelSignIn('kimi');
            await until(() => agent().signInSession?.step === 'cancelled');
            expect(agent().signInSession?.step).toBe('cancelled');
        } finally {
            service.stop();
        }
    });

    test('has no reading of who is signed in, no model list and no usage: the CLI prints none as data', () => {
        // `kimi` has no `status` or `whoami`, and `kimi provider list --json` prints the raw config, API keys included (2.8.1).
        expect(kimi.read).toBeUndefined();
        expect(kimi.models).toBeUndefined();
    });
});

describe('Kimi Code update and install', () => {
    test('updates a copy the person installed with `kimi update --yes`, which a program with no terminal needs to install', async () => {
        const s = setup('2.8.1');
        const { maintenance, info, settle } = maintenanceFor(s.registry, 'kimi', kimi, join(s.dir, 'data'));

        expect(updateCommand(kimi)).toBe('kimi update --yes');
        expect(await info()).toMatchObject({ version: '2.8.1', canUpdate: true, updateCommand: 'kimi update --yes' });

        s.set('next-version', '2.9.0');
        maintenance.start('kimi', 'update');

        const done = await settle();

        expect(done.version).toBe('2.9.0');
        expect(done.maintenance).toEqual({
            state: 'done',
            action: 'update',
            message: 'Updated from 2.8.1 to 2.9.0',
            log: 'Updated @moonshot-ai/kimi-code to 2.9.0. Restart the CLI to use the new version.\n',
        });
        expect(s.log()).toContain('kimi update --yes');
        maintenance.stop();
    });

    test('says what the CLI said when it has nothing newer', async () => {
        const s = setup('2.8.1');
        const { maintenance, settle } = maintenanceFor(s.registry, 'kimi', kimi, join(s.dir, 'data'));

        maintenance.start('kimi', 'update');
        expect((await settle()).maintenance).toEqual({
            state: 'done',
            action: 'update',
            message: 'Kimi Code is already up to date (v2.8.1).',
            log: 'Kimi Code is already up to date (v2.8.1).\n',
        });
        maintenance.stop();
    });

    test('reads the newest release from npm`s `latest`', async () => {
        const asked: string[] = [];
        const fetcher = (async (url: string) => {
            asked.push(url);

            return Response.json({ name: '@moonshot-ai/kimi-code', version: '2.8.1' });
        }) as unknown as typeof fetch;
        const failing = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
        const odd = (async () => Response.json({})) as unknown as typeof fetch;
        const signal = new AbortController().signal;

        expect(await kimi.latestRelease!(fetcher, signal)).toBe('2.8.1');
        expect(asked).toEqual(['https://registry.npmjs.org/@moonshot-ai%2fkimi-code/latest']);
        await expect(kimi.latestRelease!(failing, signal)).rejects.toThrow('Cannot read the Kimi Code release');
        await expect(kimi.latestRelease!(odd, signal)).rejects.toThrow('Invalid Kimi Code release');
    });

    describe('a managed copy from npm', () => {
        test('is installed without running the package`s scripts, and without a vendor script', async () => {
            const s = bareMachine(kimi, { nodeVersion: '22.19.0', latest: '2.8.1' });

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

        test('goes for a Node.js of its own when the selected one is older than the 22.19 the package asks for, and says what that lacks', async () => {
            const s = bareMachine(kimi, { nodeVersion: '22.16.0', latest: '2.8.1' });

            s.maintenance.start('kimi', 'install');

            const failed = await s.settle();

            expect(failed.maintenance).toMatchObject({
                state: 'failed',
                message: 'Install tar in the selected environment, then try again',
            });
            expect(s.npmRan()).toBe(false);
            s.maintenance.stop();
        });
    });
});
