import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { ToolBridge } from '../src/engine/acp/bridge';
import { AcpEngine } from '../src/engine/acp/engine';
import { PROVIDERS } from '../src/providers/builtin';
import { qwen } from '../src/providers/qwen';
import { ProvidersService } from '../src/providers/service';
import { updateCommand } from '../src/providers/updater';
import { collect, textOf } from './acp-helpers';
import { bareMachine, cleanUpRigs, fakeCliRig, maintenanceFor } from './fake-agent-cli-rig';

import type { PermissionPresetId } from '@clowdy/protocol';

afterEach(cleanUpRigs);

const setup = (version = '0.29.2') => fakeCliRig('qwen', qwen, version);

describe('Qwen Code as a provider', () => {
    test('is registered after Kimi Code, starts `qwen --acp` and names `qwen` as the place to sign in', async () => {
        expect(PROVIDERS.map(provider => provider.spec.id).slice(0, 5)).toEqual([
            'claude',
            'codex',
            'cursor',
            'kimi',
            'qwen',
        ]);
        expect(qwen.spec).toMatchObject({
            id: 'qwen',
            name: 'Qwen Code',
            programs: ['qwen'],
            launch: { kind: 'binary', args: ['--acp'] },
            login: 'qwen',
        });

        const s = setup();
        const info = (await s.registry.list())[0]!;

        expect(info).toMatchObject({
            id: 'qwen',
            status: 'ready',
            version: '0.29.2',
            path: s.program,
            login: 'qwen',
        });
        expect(await s.registry.resolve('qwen')).toMatchObject({
            ok: true,
            agent: { command: s.program, args: ['--acp'] },
        });
    });

    test('a person who has not set up auth gets the command to run, not the raw -32000', async () => {
        const s = setup();
        const engine = new AcpEngine('qwen', { registry: s.registry, bridge: new ToolBridge() });
        const session = engine.start({ cwd: s.dir, prompt: 'hello', tools: [], signal: new AbortController().signal });
        const events = await collect(session);

        expect(events.at(-1)).toMatchObject({
            type: 'error',
            code: 'not_logged_in',
            message: 'Qwen Code is not signed in. Run `qwen` in a terminal, then start again.',
        });
        expect(s.log()).toContain('qwen --acp');
    });

    test.each([
        // The modes `qwen --acp` 0.29.2 lists, each with the same words as its `--approval-mode`; a session opens on `auto`.
        ['ask', 'auto', 'default', 'ask'],
        ['accept-edits', 'auto', 'auto-edit', 'ask'],
        ['full', 'auto', 'yolo', 'allow'],
        ['ask', 'yolo', 'default', 'ask'],
    ] as const)(
        'the %s preset moves a signed-in session from `%s` to the mode `%s` and answers requests with `%s`',
        async (preset, start, mode, answer) => {
            const s = setup();

            s.signIn();
            s.set('start-mode', start);
            s.registry.update('qwen', { permission: preset as PermissionPresetId });

            const resolved = await s.registry.resolve('qwen');

            expect(resolved.ok && resolved.agent.permission).toMatchObject({ preset, mode, answer });

            const engine = new AcpEngine('qwen', { registry: s.registry, bridge: new ToolBridge() });
            const events = await collect(
                engine.start({ cwd: s.dir, prompt: 'hello', tools: [], signal: new AbortController().signal })
            );

            expect(events.at(-1)).toMatchObject({ type: 'done' });
            expect(textOf(events)).toContain(`answers in ${mode}`);
            expect(s.log().filter(line => line.startsWith('set '))).toEqual([`set mode=${mode}`]);
        }
    );

    test('offers the four presets of the client and starts on `auto`, which is where Qwen Code starts', async () => {
        const s = setup();

        s.signIn();

        const resolved = await s.registry.resolve('qwen');
        const events = await collect(
            new AcpEngine('qwen', { registry: s.registry, bridge: new ToolBridge() }).start({
                cwd: s.dir,
                prompt: 'hello',
                tools: [],
                signal: new AbortController().signal,
            })
        );

        expect(qwen.permissions?.presets.map(preset => preset.id)).toEqual(['ask', 'accept-edits', 'auto', 'full']);
        expect(resolved.ok && resolved.agent.permission).toMatchObject({ preset: 'auto', mode: 'auto', answer: 'ask' });
        expect(textOf(events)).toContain('answers in auto');
        expect(s.log().filter(line => line.startsWith('set '))).toEqual([]);
    });
});

describe('Qwen Code sign-in', () => {
    test('has no sign-in for the daemon to run and no reading of who is signed in', async () => {
        const s = setup();
        const info = {
            id: 'qwen',
            name: 'Qwen Code',
            custom: false,
            enabled: true,
            status: 'ready',
            launch: 'qwen --acp',
            login: 'qwen',
        } as const;
        const service = new ProvidersService({
            registry: s.registry,
            providers: [qwen],
            announce: () => {},
            cwd: s.dir,
            home: s.dir,
        });

        try {
            // `qwen auth` is removed and the handshake offers only an OpenAI key, whatever `--auth-type` says (0.29.2): the sign-in is the `/auth` menu of the TUI.
            expect(qwen.login).toBeUndefined();
            expect(qwen.read).toBeUndefined();
            expect(qwen.models).toBeUndefined();
            expect(service.decorate([info])[0]).toMatchObject({ login: 'qwen' });
            expect(service.decorate([info])[0]?.canSignIn).toBeUndefined();
            expect(() => service.signIn('qwen')).toThrow('Clowdy cannot sign in to Qwen Code for you');
        } finally {
            service.stop();
        }
    });
});

describe('Qwen Code update and install', () => {
    test('updates a standalone install with `qwen update`, which never asks', async () => {
        const s = setup('0.29.2');
        const { maintenance, info, settle } = maintenanceFor(s.registry, 'qwen', qwen, join(s.dir, 'data'));

        expect(updateCommand(qwen)).toBe('qwen update');
        expect(await info()).toMatchObject({ version: '0.29.2', canUpdate: true, updateCommand: 'qwen update' });

        s.set('standalone', '');
        s.set('next-version', '0.30.0');
        maintenance.start('qwen', 'update');

        const done = await settle();

        expect(done.version).toBe('0.30.0');
        expect(done.maintenance).toEqual({ state: 'done', action: 'update', message: 'Updated from 0.29.2 to 0.30.0' });
        expect(s.log()).toContain('qwen update');
        maintenance.stop();
    });

    test('shows the command Qwen Code printed when an install of a package manager is not one it updates itself', async () => {
        const s = setup('0.29.2');
        const { maintenance, settle } = maintenanceFor(s.registry, 'qwen', qwen, join(s.dir, 'data'));

        s.set('next-version', '0.30.0');
        maintenance.start('qwen', 'update');

        const done = await settle();

        expect(done.version).toBe('0.29.2');
        expect(done.maintenance).toMatchObject({ state: 'done', action: 'update' });
        expect(done.maintenance?.message).toContain('npm install -g @qwen-code/qwen-code@0.30.0');
        maintenance.stop();
    });

    test('says what the CLI said when it has nothing newer', async () => {
        const s = setup('0.29.2');
        const { maintenance, settle } = maintenanceFor(s.registry, 'qwen', qwen, join(s.dir, 'data'));

        maintenance.start('qwen', 'update');
        expect((await settle()).maintenance).toEqual({
            state: 'done',
            action: 'update',
            message: 'Qwen Code 0.29.2 is up to date!',
        });
        maintenance.stop();
    });

    test('reads the newest release from npm`s `latest`', async () => {
        const asked: string[] = [];
        const fetcher = (async (url: string) => {
            asked.push(url);

            return Response.json({ name: '@qwen-code/qwen-code', version: '0.29.2' });
        }) as unknown as typeof fetch;
        const failing = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
        const odd = (async () => Response.json({})) as unknown as typeof fetch;
        const signal = new AbortController().signal;

        expect(await qwen.latestRelease!(fetcher, signal)).toBe('0.29.2');
        expect(asked).toEqual(['https://registry.npmjs.org/@qwen-code%2fqwen-code/latest']);
        await expect(qwen.latestRelease!(failing, signal)).rejects.toThrow('Cannot read the Qwen Code release');
        await expect(qwen.latestRelease!(odd, signal)).rejects.toThrow('Invalid Qwen Code release');
    });

    describe('a managed copy from npm', () => {
        test('is installed without running the package`s scripts, and without a vendor script', async () => {
            const s = bareMachine(qwen, { nodeVersion: '22.16.0', latest: '0.29.2' });

            expect(await s.info()).toMatchObject({ status: 'missing', canInstall: true });
            expect(qwen.installer).toBeUndefined();
            s.maintenance.start('qwen', 'install');

            const done = await s.settle();

            expect(done).toMatchObject({
                status: 'ready',
                version: '0.29.2',
                maintenance: { state: 'done', action: 'install' },
            });
            expect(s.npmLog()).toContain('--ignore-scripts @qwen-code/qwen-code@0.29.2');
            expect(done.path).toContain(join('provider-clients', 'qwen'));
            s.maintenance.stop();
        });

        test('is refused on a Node older than the 22 the package asks for', async () => {
            const s = bareMachine(qwen, { nodeVersion: '20.18.0', latest: '0.29.2' });

            s.maintenance.start('qwen', 'install');

            const failed = await s.settle();

            expect(failed.maintenance).toMatchObject({
                state: 'failed',
                message: 'Install Node.js 22.0.0 or newer in the selected environment',
            });
            expect(s.npmRan()).toBe(false);
            s.maintenance.stop();
        });
    });
});
