import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { PROVIDERS } from '../src/providers/builtin';
import { Maintenance } from '../src/providers/maintenance';
import { installCommand, runInstaller } from '../src/providers/updater';
import { runTerminalOperation } from '../src/terminals/operation';
import { TerminalService } from '../src/terminals/service';

import type { Project } from '@clowdy/protocol';
import type { OperationRunner } from '../src/providers/maintenance';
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
    options: {
        response?: (url: string) => Response;
        shell?: 'bash' | 'sh';
        args?: string[];
        /** The vendor's server accepts the request and says nothing; the request ends only when it is aborted, as a real one does. */
        hang?: boolean;
        downloadTimeoutMs?: number;
        operationRunner?: (dir: string) => OperationRunner;
        explainFailure?: (output: string) => string | undefined;
        fallbackOnly?: boolean;
        platform?: NodeJS.Platform;
    } = {}
) {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-installer-'));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const original = PROVIDERS.find(provider => provider.spec.id === id)!;
    const provider: Provider = {
        ...original,
        installer: {
            url: URL,
            shell: options.shell ?? 'sh',
            ...(options.args && { args: options.args }),
            ...(options.explainFailure && { explainFailure: options.explainFailure }),
        },
    };
    const requested: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
        requested.push(String(input));
        if (options.hang)
            return new Promise<Response>((_, reject) =>
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
            );
        return options.response?.(String(input)) ?? new Response(script(bin));
    }) as unknown as typeof fetch;
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery: new Discovery({
            env: { PATH: options.fallbackOnly ? join(dir, 'empty') : `${bin}:/bin:/usr/bin` },
            loginPath: async () => '',
            installDirs: [],
            fallbackDirs: () => (options.fallbackOnly ? [bin] : []),
        }),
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
        fetcher,
        options.downloadTimeoutMs,
        options.operationRunner?.(dir),
        options.platform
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

describe('PowerShell vendor installation', () => {
    test('passes the downloaded installer and declared switches to a noninteractive process as data', async () => {
        const provider = PROVIDERS.find(provider => provider.spec.id === 'hermes')!;
        const source = '# The PowerShell installer\nparam([switch]$NonInteractive)\n';
        let temporaryFile: string | undefined;
        const result = await runInstaller(provider, {
            shell: 'powershell.exe',
            env: {},
            fetcher: (async url => {
                expect(url).toBe('https://hermesagent.com/install.ps1');
                return new Response(source);
            }) as typeof fetch,
            signal: new AbortController().signal,
            windows: provider.windowsInstaller!,
            runner: async (command, args, options) => {
                expect(command).toBe('powershell.exe');
                expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
                expect(args.join(' ')).not.toContain(source);
                temporaryFile = options.env.CLOWDY_INSTALL_SCRIPT!;
                expect(readFileSync(temporaryFile, 'utf8')).toBe(source);
                expect(JSON.parse(options.env.CLOWDY_INSTALL_SWITCHES!)).toEqual([
                    '-NonInteractive',
                    '-NoGatewayService',
                    '-SkipBrowser',
                    '-SkipComputerUse',
                ]);
                expect(options.env.CLOWDY_INSTALL_REPORTS_EXIT_CODE).toBe('1');
                return { code: 0, stdout: 'Installed', stderr: '', timedOut: false };
            },
        });

        expect(result).toEqual({ ok: true, message: 'Installed' });
        expect(existsSync(temporaryFile!)).toBe(false);
    });

    test('does not start PowerShell for an HTML response', async () => {
        const provider = PROVIDERS.find(provider => provider.spec.id === 'cursor')!;
        const result = await runInstaller(provider, {
            shell: 'powershell.exe',
            env: {},
            fetcher: (async () => new Response('<html>Installer unavailable</html>')) as unknown as typeof fetch,
            signal: new AbortController().signal,
            windows: provider.windowsInstaller!,
            runner: async () => {
                throw new Error('The HTML response must not be passed to PowerShell');
            },
        });

        expect(result).toEqual({ ok: false, message: 'The installer address did not return a script' });
    });
});

/** An installer that makes a program `name` printing `version`. */
const makes = (name: string, version: string) => (bin: string) =>
    `#!/bin/sh
echo "Downloading ${name}"
printf '#!/bin/sh\\necho "${version} (fake)"\\n' > "${bin}/${name}"
chmod +x "${bin}/${name}"
echo "Installed ${name} to ${bin}"
`;

describe('WinGet installation', () => {
    test.skipIf(process.platform === 'win32')(
        'offers and verifies the documented Windows Claude Code package',
        async () => {
            const which = Bun.which;
            const locate = spyOn(Bun, 'which').mockImplementation((name, options) =>
                name === 'winget.exe' ? 'C:\\WindowsApps\\winget.exe' : which(name, options)
            );
            const s = setup('claude', () => '', {
                platform: 'win32',
                operationRunner:
                    dir =>
                    async ({ program, args }) => {
                        expect(program).toBe('C:\\WindowsApps\\winget.exe');
                        expect(args).toEqual([
                            'install',
                            '--id',
                            'Anthropic.ClaudeCode',
                            '--exact',
                            '--source',
                            'winget',
                            '--accept-package-agreements',
                            '--accept-source-agreements',
                            '--scope',
                            'user',
                            '--no-upgrade',
                            '--disable-interactivity',
                        ]);
                        writeFileSync(join(dir, 'bin', 'claude'), '#!/bin/sh\necho "2.1.100 (Claude Code)"\n', {
                            mode: 0o755,
                        });
                        return 0;
                    },
            });

            try {
                expect(await s.info()).toMatchObject({ status: 'missing', canInstall: true });
                s.maintenance.start('claude', 'install');
                expect(await s.settle()).toMatchObject({
                    path: join(s.bin, 'claude'),
                    version: '2.1.100',
                    maintenance: { state: 'done', action: 'install' },
                });
            } finally {
                s.maintenance.stop();
                locate.mockRestore();
            }
        }
    );

    test('keeps installation manual when WinGet is unavailable', async () => {
        const which = Bun.which;
        const locate = spyOn(Bun, 'which').mockImplementation((name, options) =>
            name === 'winget.exe' ? null : which(name, options)
        );
        const s = setup('claude', () => '', {
            platform: 'win32',
            operationRunner: () => async () => {
                throw new Error('WinGet must not run');
            },
        });

        try {
            expect((await s.info()).canInstall).toBeUndefined();
            expect(() => s.maintenance.start('claude', 'install')).toThrow(
                'Automatic installation is not supported in this environment'
            );
        } finally {
            s.maintenance.stop();
            locate.mockRestore();
        }
    });

    test.skipIf(process.platform === 'win32')('lets WinGet select a scope for Codex dependencies', async () => {
        const which = Bun.which;
        const locate = spyOn(Bun, 'which').mockImplementation((name, options) =>
            name === 'winget.exe' ? 'C:\\WindowsApps\\winget.exe' : which(name, options)
        );
        const s = setup('codex', () => '', {
            platform: 'win32',
            operationRunner: () => async () => 0,
        });
        try {
            expect((await s.info()).installCommand).toBe(
                'winget install --id OpenAI.Codex --exact --source winget --accept-package-agreements --accept-source-agreements --no-upgrade --disable-interactivity'
            );
        } finally {
            s.maintenance.stop();
            locate.mockRestore();
        }
    });
});

describe('global installation', () => {
    test.skipIf(process.platform === 'win32')('runs interactively and discovers the user installation', async () => {
        const terminals = new TerminalService();
        const s = setup('codex', () => '', {
            operationRunner: dir => {
                const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: dir }] } as unknown as Project;
                return (command, signal, onStart) => runTerminalOperation(terminals, project, command, signal, onStart);
            },
        });
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v24.0.0\n', { mode: 0o755 });
        writeFileSync(
            join(s.bin, 'npm'),
            `#!/bin/sh
[ "$1" = install ] && [ "$2" = -g ] && [ "$3" = @openai/codex ] || exit 42
printf 'Continue? '
read answer
[ "$answer" = Y ] || exit 1
printf '#!/bin/sh\\necho "codex-cli 1.2.3"\\n' > '${s.bin}/codex'
/bin/chmod +x '${s.bin}/codex'
`,
            { mode: 0o755 }
        );
        try {
            expect((await s.info()).canInstallGlobally).toBe(true);
            s.maintenance.start('codex', 'install', 'global');
            let current;
            for (let attempt = 0; attempt < 300; attempt++) {
                current = await s.info();
                if (current.maintenance?.terminal) break;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(current?.maintenance?.terminal).toBeDefined();
            terminals.require(current!.maintenance!.terminal!.id).write('Y\r');
            expect(await s.settle()).toMatchObject({
                path: join(s.bin, 'codex'),
                version: '1.2.3',
                maintenance: { state: 'done' },
            });
            expect(existsSync(join(s.dir, 'data', 'provider-clients'))).toBe(false);
        } finally {
            s.maintenance.stop();
            terminals.stop();
        }
    });

    test.skipIf(process.platform === 'win32')(
        'reports success without discovery as failure and refuses a concurrent request',
        async () => {
            let finish: ((code: number) => void) | undefined;
            const s = setup('codex', () => '', {
                operationRunner: () => () =>
                    new Promise(resolve => {
                        finish = resolve;
                    }),
            });
            writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v24.0.0\n', { mode: 0o755 });
            writeFileSync(join(s.bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            s.maintenance.start('codex', 'install', 'global');
            expect(() => s.maintenance.start('codex', 'install', 'global')).toThrow();
            for (let attempt = 0; attempt < 300 && !finish; attempt++)
                await new Promise(resolve => setTimeout(resolve, 10));
            expect(finish).toBeDefined();
            finish!(0);
            expect((await s.settle()).maintenance).toMatchObject({ state: 'failed' });
            expect(existsSync(join(s.dir, 'data', 'provider-clients'))).toBe(false);
        }
    );

    test.skipIf(process.platform === 'win32')('reports interruption even after terminal output', async () => {
        const s = setup('codex', () => '', {
            operationRunner: () => async command => {
                command.onOutput?.('waiting for input');
                throw new Error('The operation was interrupted');
            },
        });
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v24.0.0\n', { mode: 0o755 });
        writeFileSync(join(s.bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        s.maintenance.start('codex', 'install', 'global');
        expect((await s.settle()).maintenance).toMatchObject({
            state: 'failed',
            message: 'The installation was interrupted',
        });
    });

    test.skipIf(process.platform === 'win32')('does not use private Node and npm as global prerequisites', async () => {
        const s = setup('codex', () => '', { fallbackOnly: true, operationRunner: () => async () => 0 });
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v24.0.0\n', { mode: 0o755 });
        writeFileSync(join(s.bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        s.maintenance.start('codex', 'install', 'global');
        expect((await s.settle()).maintenance).toMatchObject({
            state: 'failed',
            message: expect.stringContaining('Node.js and npm'),
        });
    });

    test.skipIf(process.platform === 'win32')('reports a Node version below the provider minimum', async () => {
        const s = setup('kimi', () => '', { operationRunner: () => async () => 0 });
        writeFileSync(join(s.bin, 'node'), '#!/bin/sh\necho v18.0.0\n', { mode: 0o755 });
        writeFileSync(join(s.bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        s.maintenance.start('kimi', 'install', 'global');
        expect((await s.settle()).maintenance).toMatchObject({
            state: 'failed',
            message: expect.stringContaining('22.19.0'),
        });
    });

    test('rejects global mode for a provider without a supported method', () => {
        const s = setup('antigravity', () => '', { operationRunner: () => async () => 0 });
        expect(() => s.maintenance.start('antigravity', 'install', 'global')).toThrow();
    });
});

describe('install with the vendor`s own installer', () => {
    test.skipIf(process.platform === 'win32')('vendor installer accepts a confirmation in its terminal', async () => {
        const terminals = new TerminalService();
        const s = setup(
            'antigravity',
            bin => `#!/bin/sh
printf "Continue? "
read answer
[ "$answer" = Y ] || exit 1
printf '#!/bin/sh\\necho "1.2.3"\\n' > "${bin}/agy"
chmod +x "${bin}/agy"
`,
            {
                operationRunner: dir => {
                    const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: dir }] } as unknown as Project;
                    return (command, signal, onStart) =>
                        runTerminalOperation(terminals, project, command, signal, onStart);
                },
            }
        );
        try {
            s.maintenance.start('antigravity', 'install');
            let current;
            for (let attempt = 0; attempt < 300; attempt++) {
                current = await s.info();
                if (current.maintenance?.terminal) break;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(current?.maintenance?.terminal).toBeDefined();
            expect(current?.path).toBeUndefined();
            terminals.require(current!.maintenance!.terminal!.id).write('Y\r');
            expect(await s.settle()).toMatchObject({ version: '1.2.3', maintenance: { state: 'done' } });
        } finally {
            s.maintenance.stop();
            terminals.stop();
        }
    });

    test.skipIf(process.platform === 'win32')(
        'a terminal installer keeps output needed to explain a failure',
        async () => {
            const terminals = new TerminalService();
            const s = setup(
                'hermes',
                () => '#!/bin/sh\necho "sudo: a password is required"\necho "libatomic.so.1 missing"\nexit 3\n',
                {
                    explainFailure: PROVIDERS.find(provider => provider.spec.id === 'hermes')!.installer!
                        .explainFailure,
                    operationRunner: dir => {
                        const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: dir }] } as unknown as Project;
                        return (command, signal, onStart) =>
                            runTerminalOperation(terminals, project, command, signal, onStart);
                    },
                }
            );
            try {
                s.maintenance.start('hermes', 'install');
                expect((await s.settle()).maintenance).toMatchObject({
                    state: 'failed',
                    message: expect.stringContaining('libatomic1'),
                });
            } finally {
                s.maintenance.stop();
                terminals.stop();
            }
        }
    );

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
        expect(done.maintenance).toMatchObject({ state: 'done', action: 'install', message: 'Installed 1.2.3' });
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
        expect(failed.maintenance).toMatchObject({
            state: 'failed',
            action: 'install',
            message: 'Downloading Fatal: Unsupported architecture: riscv',
        });
        expect(failed.path).toBeUndefined();
        expect(failed.canInstall).toBe(true);
        s.maintenance.stop();
    });

    test('says what the host lacks when the installer left it only in its output: Hermes on a bare Ubuntu', async () => {
        // What the script printed in a container with no libatomic1 (2026-12-03), shortened; its last lines say nothing the person can act on.
        const s = setup(
            'hermes',
            () => `#!/bin/sh
echo "→ Node needs libatomic.so.1; trying non-interactive sudo -n apt-get install -y libatomic1"
echo "sudo: a password is required" >&2
echo "sudo: a password is required" >&2
echo "✗ pm install failed" >&2
exit 1
`,
            { explainFailure: PROVIDERS.find(provider => provider.spec.id === 'hermes')!.installer!.explainFailure }
        );
        s.maintenance.start('hermes', 'install');
        const failed = await s.settle();
        expect(failed.maintenance).toMatchObject({
            state: 'failed',
            action: 'install',
            message:
                'Hermes needs the libatomic1 package on this server: install it as an administrator (Debian and Ubuntu: `sudo apt install libatomic1`), then try again',
        });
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

    test('hands the installer the home folder and the search path, and no key or token of the person`s', async () => {
        const seen = join(tmpdir(), `clowdy-installer-keys-${process.pid}`);
        dirs.push(seen);
        const s = setup(
            'claude',
            bin => `#!/bin/sh
echo "key=\${ANTHROPIC_API_KEY:-none} gh=\${GITHUB_TOKEN:-none} aws=\${AWS_SECRET_ACCESS_KEY:-none} openai=\${OPENAI_API_KEY:-none} home=\${HOME:-none} proxy=\${HTTPS_PROXY:-none}" > "${seen}"
printf '#!/bin/sh\\necho 2.1.0\\n' > "${bin}/claude"
chmod +x "${bin}/claude"
`,
            { shell: 'bash' }
        );
        const names = ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'HTTPS_PROXY'];
        const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
        for (const name of names)
            process.env[name] = name === 'HTTPS_PROXY' ? 'http://proxy.example:3128' : 'sk-test-secret';
        try {
            s.maintenance.start('claude', 'install');
            expect((await s.settle()).maintenance?.state).toBe('done');
        } finally {
            for (const name of names) {
                if (original[name] === undefined) delete process.env[name];
                else process.env[name] = original[name];
            }
        }
        expect(readFileSync(seen, 'utf8').trim()).toBe(
            `key=none gh=none aws=none openai=none home=${process.env.HOME} proxy=http://proxy.example:3128`
        );
        s.maintenance.stop();
    });

    test.each([
        [
            'an installer that says it is far too large',
            () => new Response('#!/bin/sh\necho hi\n', { headers: { 'content-length': String(3 * 1024 * 1024) } }),
            'larger than an installer should be',
        ],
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

    test('gives up on an installer that never arrives, and lets the person press the button again', async () => {
        const marker = join(tmpdir(), `clowdy-installer-late-${process.pid}`);
        dirs.push(marker);
        const s = setup('antigravity', () => '', {
            hang: true,
            downloadTimeoutMs: 100,
        });
        s.maintenance.start('antigravity', 'install');
        const failed = await s.settle();
        expect(failed.maintenance?.state === 'failed' && failed.maintenance.message).toBe(
            'The installer could not be downloaded in time'
        );
        expect(failed.canInstall).toBe(true);
        expect(existsSync(marker)).toBe(false);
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
        expect(installCommand(PROVIDERS.find(provider => provider.spec.id === 'codex')!)).toBeUndefined();
    });
});
