import { afterAll, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROUTES } from '@clowdy/protocol';

import { memberActor } from '../src/actor';
import { HostedBrowserSetupService } from '../src/browser/setup';
import { createRoutes } from '../src/http/routes';
import { runProgram } from '../src/process/run';
import { runTerminalOperation } from '../src/terminals/operation';
import { cleanTempDirs, startHarness, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);

// Break: keeping only the configured path makes a newly installed browser invisible.
test('setup discovers a newly installed engine without changing configuration', async () => {
    const directory = tempDir();
    const setup = new HostedBrowserSetupService({
        env: () => ({ PATH: directory }),
        platform: 'linux',
        fallbackPaths: [],
    });
    await writeFile(join(directory, 'google-chrome'), '#!/bin/sh\necho unrelated-program\n', { mode: 0o755 });
    expect((await setup.read()).installed).toBe(false);
    await writeFile(join(directory, 'chromium'), '#!/bin/sh\necho "Chromium 159.0.8154.112"\n', { mode: 0o755 });
    expect((await setup.read()).installed).toBe(true);
});

// Break: returning unavailable instead of starting an approved machine-scoped terminal job.
test('concurrent install requests share one job and discover its result', async () => {
    const directory = tempDir();
    const distro = join(directory, 'os-release');
    await writeFile(distro, 'ID=debian\n');
    const engine = join(directory, 'engine');
    await writeFile(engine, '#!/bin/sh\necho "Chromium 159.0.8154.112"\n', { mode: 0o755 });
    await writeFile(
        join(directory, 'apt-get'),
        `#!/bin/sh
case "$*" in
    update) exit 0 ;;
    'install -y --no-install-recommends chromium-headless-shell chromium-sandbox') /bin/cp '${engine}' '${directory}/chromium-headless-shell' ;;
    *) exit 64 ;;
esac
`,
        { mode: 0o755 }
    );
    const release = Promise.withResolvers<void>();
    let starts = 0;
    const setup = new HostedBrowserSetupService({
        env: () => ({ PATH: directory }),
        platform: 'linux',
        fallbackPaths: [],
        root: true,
        distroFile: distro,
        operationRunner: async (command, signal) => {
            starts++;
            await release.promise;
            const result = await runProgram(command.program, command.args, {
                env: command.env,
                cwd: command.cwd,
                timeoutMs: 5000,
                signal,
            });
            return result.code ?? 1;
        },
    });
    try {
        const [first, second] = await Promise.all([setup.install(), setup.install()]);
        expect([first.maintenance?.state, second.maintenance?.state, starts]).toEqual(['running', 'running', 1]);
        release.resolve();
        await waitFor(async () => (await setup.read()).maintenance?.state === 'done', 'browser install');
        expect((await setup.read()).installed).toBe(true);
    } finally {
        release.resolve();
        await setup.stop();
    }
});

// Break: setup is unreachable through the daemon API.
test('the owner can read machine browser setup through the daemon', async () => {
    const h = await startHarness();
    try {
        const response = await h.fetch(ROUTES.hostedBrowserSetup);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            installed: expect.any(Boolean),
            canInstall: expect.any(Boolean),
        });
    } finally {
        await h.stop();
    }
});

// Break: omitting owner admission exposes a machine-wide install to a project collaborator.
test.each(['GET', 'POST'])('browser setup refuses a collaborator for %s', async method => {
    const h = await startHarness();
    try {
        const url = new URL(ROUTES.hostedBrowserSetup, h.url);
        const route = createRoutes({
            services: h.daemon.services,
            actorOf: () => memberActor('fixture-backend', 'fixture-member', new Set([h.personal.id])),
            startedAt: 0,
            version: 'fixture',
            shutdown() {},
            keepOpen() {},
        }).find(candidate => candidate.method === method && candidate.pattern.test(url.pathname))!;
        expect(() => route.handle(new Request(url, { method }), url, [])).toThrow(
            expect.objectContaining({ code: 'unauthorized' })
        );
    } finally {
        await h.stop();
    }
});

// Break: swallowing the terminal's nonzero exit reports an installed engine after package failure.
test('an installer failure is visible with its real terminal and output', async () => {
    const directory = tempDir();
    const distro = join(directory, 'os-release');
    await writeFile(distro, 'ID=debian\n');
    await writeFile(join(directory, 'apt-get'), '#!/bin/sh\necho package-install-refused\nexit 42\n', { mode: 0o755 });
    const h = await startHarness();
    const setup = new HostedBrowserSetupService({
        env: () => ({ PATH: directory }),
        platform: 'linux',
        fallbackPaths: [],
        root: true,
        distroFile: distro,
        operationRunner: (command, signal, onStart) =>
            runTerminalOperation(h.daemon.services.terminals, h.personal, command, signal, onStart),
    });
    h.daemon.services.hostedBrowserSetup = setup;
    try {
        const response = await h.fetch(ROUTES.hostedBrowserSetup, { method: 'POST' });
        const started = await response.json();
        expect([response.status, started.maintenance?.state, started.maintenance?.terminal?.state]).toEqual([
            200,
            'running',
            'running',
        ]);
        await waitFor(async () => (await setup.read()).maintenance?.state === 'failed', 'failed installer');
        const result = await setup.read();
        expect({
            installed: result.installed,
            state: result.maintenance?.state,
            log: result.maintenance?.log?.trim(),
        }).toEqual({
            installed: false,
            state: 'failed',
            log: 'package-install-refused',
        });
        expect(h.daemon.services.terminals.find(started.maintenance.terminal.id)?.exitCode).toBe(42);
    } finally {
        await setup.stop();
        await h.stop();
    }
});

// Break: forgetting to abort an owned terminal leaves installation running after daemon shutdown.
test('stopping setup stops its active terminal and refuses another install', async () => {
    const directory = tempDir();
    const distro = join(directory, 'os-release');
    await writeFile(distro, 'ID=debian\n');
    await writeFile(join(directory, 'apt-get'), '#!/bin/sh\nexec /bin/sleep 20\n', { mode: 0o755 });
    const h = await startHarness();
    const setup = new HostedBrowserSetupService({
        env: () => ({ PATH: directory }),
        platform: 'linux',
        fallbackPaths: [],
        root: true,
        distroFile: distro,
        operationRunner: (command, signal, onStart) =>
            runTerminalOperation(h.daemon.services.terminals, h.personal, command, signal, onStart),
    });
    try {
        const started = await setup.install();
        await setup.stop();
        expect({
            state: (await setup.read()).maintenance?.state,
            running: h.daemon.services.terminals.find(started.maintenance!.terminal!.id)?.isRunning,
        }).toEqual({ state: 'failed', running: false });
        await expect(setup.install()).rejects.toMatchObject({ code: 'unavailable' });
    } finally {
        await setup.stop();
        await h.stop();
    }
});

// Break: ignoring the configured override silently selects a different installed engine.
test('an explicit executable wins and a broken override does not silently select another engine', async () => {
    const directory = tempDir();
    const executable = join(directory, 'selected');
    await writeFile(executable, '#!/bin/sh\nexit 64\n', { mode: 0o755 });
    await writeFile(join(directory, 'chromium'), '#!/bin/sh\necho "Chromium 159.0.8154.112"\n', { mode: 0o755 });
    const env = { PATH: directory, CLOWDY_HOSTED_BROWSER: executable };
    const setup = new HostedBrowserSetupService({ env: () => env, platform: 'linux', fallbackPaths: [] });
    expect(await setup.executable()).toBe(executable);
    env.CLOWDY_HOSTED_BROWSER = join(directory, 'missing');
    expect(await setup.read()).toEqual({ installed: false, canInstall: false });
});
