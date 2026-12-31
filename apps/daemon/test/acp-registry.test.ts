import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { CONTEXT_LIMITS } from '@clowdy/protocol';

import { Discovery, parseVersion, readLoginPath } from '../src/engine/acp/discovery';
import { buildAgentEnv, withRtk } from '../src/engine/acp/env';
import { AgentRegistry, AgentRegistryError } from '../src/engine/acp/registry';
import { windowsScriptCommand } from '../src/process/windows-command';
import { PROVIDERS } from '../src/providers/builtin';

import type { AgentPermissions } from '@clowdy/protocol';

const SPECS = PROVIDERS.map(provider => provider.spec);
const STABLE_ADAPTER = /^(?:@[a-z0-9-]+\/)?[a-z0-9-]+@\d+\.\d+\.\d+$/;

/** What `AgentInfo.permissions` says for an agent whose provider declares none and whose person chose nothing: the client's pair, on Full access. */
const GENERIC_PERMISSIONS: AgentPermissions = {
    presets: [
        {
            id: 'ask',
            name: 'Ask for approval',
            nameMessage: { key: 'daemon_permission_ask' },
            description: expect.any(String),
            descriptionMessage: { key: expect.any(String) },
        },
        {
            id: 'full',
            name: 'Full access',
            nameMessage: { key: 'daemon_permission_full' },
            description: expect.any(String),
            descriptionMessage: { key: expect.any(String) },
        },
    ],
    global: 'full',
    effective: 'full',
};

let root: string;
let bin: string;

/** The package an adapter agent is fetched as, from the catalog, so a new pin touches no test. */
function pinned(id: string): string {
    const launch = SPECS.find(agent => agent.id === id)?.launch;

    if (launch?.kind !== 'package') throw new Error(`${id} is not run from a package`);

    return launch.package;
}

/** An executable that prints `output` when run. */
function program(name: string, output: string): string {
    const path = join(bin, name);

    writeFileSync(path, `#!/bin/sh\necho "${output}"\n`);
    chmodSync(path, 0o755);

    return path;
}

const discovery = () =>
    new Discovery({ env: { PATH: bin }, home: join(root, 'home'), loginPath: async () => undefined, installDirs: [] });

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-agents-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'home'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('shared agent settings', () => {
    test('retains mixed provider values until an explicit shared choice after restart', () => {
        const dataDir = join(root, 'data');
        const reg = new AgentRegistry({ discovery: discovery(), dataDir });
        reg.update('claude', { settings: { subagents: false } });
        reg.update('codex', { settings: { subagents: true } });
        expect([reg.setting('claude', 'subagents'), reg.setting('codex', 'subagents')]).toEqual([false, true]);
        reg.setSharedSetting('subagents', false);
        const restarted = new AgentRegistry({ discovery: discovery(), dataDir });
        expect([restarted.setting('claude', 'subagents'), restarted.setting('codex', 'subagents')]).toEqual([
            false,
            false,
        ]);
        const stored = JSON.parse(readFileSync(join(dataDir, 'agents.json'), 'utf8'));
        expect(stored.overrides.codex.settings.subagents).toBe(true);
    });
    test('reports native sub-agent support and enablement per provider', () => {
        const dataDir = join(root, 'native-subagents');
        const reg = new AgentRegistry({ discovery: discovery(), dataDir });

        expect(reg.supportsNativeSubagents('fake')).toBe(true);
        expect(reg.supportsNativeSubagents('claude')).toBe(true);
        expect(reg.supportsNativeSubagents('codex')).toBe(true);
        expect(reg.supportsNativeSubagents('cursor')).toBe(true);
        expect(reg.supportsNativeSubagents('antigravity')).toBe(false);
        expect(reg.supportsNativeSubagents('opencode')).toBe(false);
        expect(reg.supportsNativeSubagents('custom-missing')).toBe(false);

        expect(reg.nativeSubagentsEnabled('fake')).toBe(true);
        expect(reg.nativeSubagentsEnabled('claude')).toBe(true);
        expect(reg.nativeSubagentsEnabled('codex')).toBe(true);
        expect(reg.nativeSubagentsEnabled('cursor')).toBe(true);
        expect(reg.nativeSubagentsEnabled('antigravity')).toBe(false);

        reg.setSharedSetting('subagents', false);
        expect(reg.nativeSubagentsEnabled('fake')).toBe(false);
        expect(reg.nativeSubagentsEnabled('claude')).toBe(false);
        expect(reg.nativeSubagentsEnabled('codex')).toBe(false);
        expect(reg.nativeSubagentsEnabled('cursor')).toBe(false);
        expect(reg.nativeSubagentsEnabled('antigravity')).toBe(false);
    });
    test('persists a registered Git text provider and rejects unsupported agents without changing the choice', () => {
        const dataDir = join(root, 'additional-provider');
        const additional = {
            spec: { id: 'other', name: 'Other', programs: ['other'], launch: { kind: 'binary' as const, args: [] } },
            gitTextPriority: 20,
            commitMessage: { kind: 'custom' as const, run: async () => 'fix: example' },
            pullRequest: { kind: 'repository' as const, run: async () => '{"title":"Example","body":"Details"}' },
        };
        const providers = [...PROVIDERS, additional];
        const reg = new AgentRegistry({ discovery: discovery(), dataDir, providers });
        reg.setCommitMessageProvider('other');
        expect(() => reg.setCommitMessageProvider('kimi')).toThrow(AgentRegistryError);
        const reloaded = new AgentRegistry({ discovery: discovery(), dataDir, providers });
        expect(reloaded.gitTextProviders()).toEqual([
            'codex',
            'claude',
            'cursor',
            'opencode',
            'pi',
            'grok',
            'copilot',
            'hermes',
            'antigravity',
            'other',
        ]);
        expect(reloaded.setting('other', 'commitMessage')).toBe(true);
        expect(reloaded.setting('codex', 'commitMessage')).toBe(false);
    });
    test('persists a Cursor choice and Off without retaining earlier choices', () => {
        const dataDir = join(root, 'provider-data');
        const reg = new AgentRegistry({ discovery: discovery(), dataDir });
        reg.setCommitMessageProvider('claude');
        reg.setCommitMessageProvider('cursor');
        const reloaded = new AgentRegistry({ discovery: discovery(), dataDir });
        expect(['codex', 'claude', 'cursor'].map(id => reloaded.setting(id, 'commitMessage'))).toEqual([
            false,
            false,
            true,
        ]);
        reloaded.setCommitMessageProvider(null);
        const off = new AgentRegistry({ discovery: discovery(), dataDir });
        expect(['codex', 'claude', 'cursor'].map(id => off.setting(id, 'commitMessage'))).toEqual([
            false,
            false,
            false,
        ]);
    });
});

describe('Antigravity', () => {
    test('discovers the separate agent and preserves Gemini settings', async () => {
        const dataDir = join(root, 'antigravity-data');
        mkdirSync(dataDir);
        const oldSettings = {
            enabled: false,
            path: '/old/gemini',
            env: { EXAMPLE: 'kept' },
            permission: 'accept-edits',
        };
        writeFileSync(join(dataDir, 'agents.json'), JSON.stringify({ agents: [], overrides: { gemini: oldSettings } }));
        const reg = new AgentRegistry({ discovery: discovery(), dataDir });
        program('gemini', '1.0.0');
        expect((await reg.list()).some(agent => agent.id === 'gemini')).toBe(false);
        expect((await reg.resolve('gemini')).ok).toBe(false);
        reg.update('claude', { enabled: false });
        // The file is rewritten, and a value that was plain in it is sealed now.
        expect(JSON.parse(readFileSync(join(dataDir, 'agents.json'), 'utf8')).overrides.gemini).toEqual({
            ...oldSettings,
            env: { EXAMPLE: expect.stringMatching(/^enc:v1:/) },
        });
        expect((await reg.resolve('antigravity')).ok).toBe(false);
        const agy = program('agy', '1.5.22');
        reg.refresh();
        expect(await reg.resolve('antigravity')).toMatchObject({
            ok: true,
            agent: {
                command: agy,
                args: ['acp', '--process-per-session'],
                permission: { preset: 'full', answer: 'allow' },
            },
        });
        const restarted = new AgentRegistry({ discovery: discovery(), dataDir });
        expect((await restarted.list()).some(agent => agent.id === 'gemini')).toBe(false);
        expect(await restarted.resolve('antigravity')).toMatchObject({ ok: true });
    });
});

describe('the catalog', () => {
    test('fetches each adapter at one exact, stable version, never a range, a tag or a preview', () => {
        const packages = SPECS.flatMap(agent => (agent.launch.kind === 'package' ? [agent.launch.package] : []));

        expect(packages.length).toBeGreaterThan(0);

        for (const name of packages) {
            expect(name).toMatch(STABLE_ADAPTER);
        }
    });

    test.each([
        ['pi-acp@0.0.35', true],
        ['@vendor/adapter@1.2.3', true],
        ['pi-acp@^0.0.35', false],
        ['pi-acp@~0.0.35', false],
        ['pi-acp@latest', false],
        ['pi-acp@0.0.35-beta.1', false],
        ['@vendor/adapter@1.2.3-rc.1', false],
    ])('accepts only exact stable adapter pins: %s', (name, valid) => {
        expect(STABLE_ADAPTER.test(name)).toBe(valid);
    });
});

describe('buildAgentEnv', () => {
    test("passes the user's environment, drops the daemon's secrets and the names it is told to scrub, and sets the path", () => {
        const env = buildAgentEnv({
            daemonEnv: {
                HOME: '/h',
                PATH: '/bare',
                CLOWDY_TOKEN: 't',
                CLOWDY_CLAUDE_API_KEY: 'k',
                ELECTRON_RUN_AS_NODE: '1',
                NODE_OPTIONS: '--x',
                CLAUDECODE: '1',
                ANTHROPIC_API_KEY: 'sk',
                HTTPS_PROXY: 'p',
                CODEX_HOME: '/c',
            },
            path: '/login:/bare',
            scrub: [/^ANTHROPIC_API_KEY$/],
            set: { CLAUDE_CODE_EXECUTABLE: '/usr/bin/claude' },
        });

        expect(env).toEqual({
            HOME: '/h',
            HTTPS_PROXY: 'p',
            CODEX_HOME: '/c',
            PATH: '/login:/bare',
            CLAUDE_CODE_EXECUTABLE: '/usr/bin/claude',
        });
    });

    test('a path variable spelled another way does not survive next to the real one', () => {
        expect(buildAgentEnv({ daemonEnv: { Path: 'C:\\bare' }, path: 'C:\\found' })).toEqual({ PATH: 'C:\\found' });
    });

    test('makes the bundled RTK available without changing the path when it is missing', () => {
        const env = { PATH: '/user/bin' };
        expect(withRtk(env, join(bin, 'rtk'))).toEqual(env);
        writeFileSync(join(bin, 'rtk'), 'rtk');
        expect(withRtk(env, join(bin, 'rtk'))).toEqual({ PATH: `${bin}${delimiter}/user/bin` });
    });
});

describe('Discovery', () => {
    test('registered provider directories discover its program and a custom agent', () => {
        const home = join(root, 'home');
        const extra = join(home, '.vendor', 'bin');
        mkdirSync(extra, { recursive: true });
        for (const name of ['vendor-agent', 'custom-agent']) {
            writeFileSync(join(extra, name), '#!/bin/sh\n', { mode: 0o755 });
        }
        const script = `
            import { AgentRegistry } from ${JSON.stringify(join(import.meta.dir, '../src/engine/acp/registry.ts'))};
            const registry = new AgentRegistry({ providers: [{ spec: {
                id: 'vendor', name: 'Vendor', programs: ['vendor-agent'],
                installDirs: ['.vendor/bin'], launch: { kind: 'binary', args: [] }
            } }] });
            registry.add({ id: 'custom', name: 'Custom', command: 'custom-agent', args: [] });
            const a = await registry.resolve('vendor');
            const b = await registry.resolve('custom');
            console.log(JSON.stringify([a.ok && a.agent.program, b.ok && b.agent.program]));
        `;
        const child = Bun.spawnSync([process.execPath, '-e', script], {
            env: { ...process.env, HOME: home, PATH: '/nowhere', SHELL: '/no-such-shell' },
        });
        expect([child.exitCode, child.stdout.toString().trim()]).toEqual([
            0,
            JSON.stringify([join(extra, 'vendor-agent'), join(extra, 'custom-agent')]),
        ]);
    });

    test('searches provider-declared directories after common home directories and before system directories', async () => {
        const home = join(root, 'home');
        const extra = join(home, '.new-agent', 'bin');
        mkdirSync(extra, { recursive: true });
        writeFileSync(join(extra, 'new-agent'), '#!/bin/sh\n', { mode: 0o755 });
        const found = new Discovery({
            env: { PATH: '/nowhere' },
            home,
            loginPath: async () => undefined,
            providerInstallDirs: ['.new-agent/bin'],
        });

        expect(await found.find(['new-agent'])).toEqual({ path: join(extra, 'new-agent'), name: 'new-agent' });
        expect(await found.dirs()).toEqual([
            '/nowhere',
            join(home, '.local/bin'),
            join(home, '.bun/bin'),
            join(home, '.cargo/bin'),
            join(home, '.npm-global/bin'),
            extra,
            '/opt/homebrew/bin',
            '/usr/local/bin',
        ]);
    });

    test('discovers user-scoped WinGet packages before the running app receives a new PATH', async () => {
        let userPath = '';
        const discovery = new Discovery({
            env: { LOCALAPPDATA: 'D:\\UserData', PATH: 'C:\\Windows' },
            platform: 'win32',
            loginPath: async () => userPath,
        });

        expect(await discovery.dirs()).not.toContain('D:\\CustomWinGetRoot\\Claude Code');
        userPath = 'D:\\OtherTools;D:\\CustomWinGetRoot\\Claude Code';
        discovery.refresh();
        const dirs = await discovery.dirs();
        expect(dirs.slice(0, 3)).toEqual(['C:\\Windows', 'D:\\OtherTools', 'D:\\CustomWinGetRoot\\Claude Code']);
        expect(dirs).toContain('D:\\UserData\\Microsoft\\WinGet\\Links');
    });

    test('reads the Windows Cursor version from its bundled native executable', async () => {
        if (process.platform === 'win32') return;
        const local = join(root, 'local');
        const launcher = join(local, 'cursor-agent', 'cursor-agent.ps1');
        const release = join(local, 'cursor-agent', 'versions', '2026.12.15-99da7c2');
        mkdirSync(release, { recursive: true });
        writeFileSync(launcher, 'not executed');
        writeFileSync(join(release, 'index.js'), '');
        writeFileSync(join(release, 'node.exe'), '#!/bin/sh\n[ "$2" = "--version" ] && echo 2026.12.15-99da7c2\n', {
            mode: 0o755,
        });
        const discovery = new Discovery({
            platform: 'win32',
            env: { LOCALAPPDATA: local },
            installDirs: [],
        });

        expect(await discovery.version(launcher)).toBe('2026.12.15-99da7c2');
    });

    test('uses the published Windows Cursor release while an update is staged', () => {
        const local = join(root, 'local');
        const launcher = join(local, 'cursor-agent', 'cursor-agent.ps1');
        const versions = join(local, 'cursor-agent', 'versions');
        mkdirSync(join(versions, '2026.12.16-99da7c2.new'), { recursive: true });
        const release = join(versions, '2026.12.15-99da7c2');
        mkdirSync(release);
        writeFileSync(join(release, 'node.exe'), '');
        writeFileSync(join(release, 'index.js'), '');

        const launch = windowsScriptCommand(launcher, ['acp'], 'win32', {
            LOCALAPPDATA: local,
            SystemRoot: 'C:\\Windows',
        });
        expect([launch.command, ...launch.args]).toEqual([join(release, 'node.exe'), join(release, 'index.js'), 'acp']);
    });

    test('finds a program on the search path, and the first of several names', async () => {
        const path = program('cursor-agent', 'x');

        expect(await discovery().find(['agent', 'cursor-agent'])).toEqual({ path, name: 'cursor-agent' });
        expect(await discovery().find(['nope'])).toBeUndefined();
    });

    test("searches the login shell's path and the usual install folders too", async () => {
        const login = join(root, 'login');
        const local = join(root, 'home', '.local', 'bin');

        mkdirSync(login);
        mkdirSync(local, { recursive: true });
        writeFileSync(join(login, 'viashell'), '#!/bin/sh\n', { mode: 0o755 });
        writeFileSync(join(local, 'inlocal'), '#!/bin/sh\n', { mode: 0o755 });

        const found = new Discovery({
            env: { PATH: '/nowhere' },
            home: join(root, 'home'),
            loginPath: async () => login,
            installDirs: [local],
        });

        expect((await found.find(['viashell']))?.path).toBe(join(login, 'viashell'));
        expect((await found.find(['inlocal']))?.path).toBe(join(local, 'inlocal'));
        expect((await found.dirs()).slice(0, 2)).toEqual([login, '/nowhere']);
    });

    test('the login shell is read for its PATH, and a shell that leaves a process holding its output is not waited for', async () => {
        const shell = join(bin, 'shell');

        // Prints its PATH, then leaves a background process that keeps the output pipe open for a while.
        writeFileSync(
            shell,
            '#!/bin/sh\necho "noise from a startup file"\nprintf \'__CLOWDY_PATH__/login/bin:/usr/bin__CLOWDY_PATH__\'\n(sleep 6 >&1 &)\n'
        );
        chmodSync(shell, 0o755);

        const started = Date.now();

        // The deadline is generous: the first run of a script that was just written can be slow on macOS. What matters
        // is that the 6 second background process is not waited for.
        expect(await readLoginPath({ SHELL: shell, PATH: '/usr/bin:/bin' }, 2000)).toBe('/login/bin:/usr/bin');
        expect(Date.now() - started).toBeLessThan(5000);
        expect(await readLoginPath({ SHELL: join(bin, 'no-such-shell') }, 2000)).toBeUndefined();
    });

    test('reads a version from what the program prints', async () => {
        const path = program('claude', '2.1.325 (Claude Code)');

        expect(await discovery().version(path)).toBe('2.1.325');
        expect(await discovery().version(join(bin, 'missing'))).toBeUndefined();
    });

    test("a program asked for its version does not see the daemon's secrets", async () => {
        const path = join(bin, 'tell');

        writeFileSync(path, '#!/bin/sh\necho "token=${CLOWDY_TOKEN:-none}"\n');
        chmodSync(path, 0o755);

        const probing = new Discovery({
            env: { PATH: bin, CLOWDY_TOKEN: 'secret' },
            home: join(root, 'home'),
            loginPath: async () => undefined,
            installDirs: [],
        });

        expect(await probing.version(path)).toBe('token=none');
    });

    test.each([
        ['2.1.325 (Claude Code)', '2.1.325'],
        ['codex-cli 0.166.0', '0.166.0'],
        ['2026.09.01-abcdef', '2026.09.01-abcdef'],
        ['v1.2.3-beta.1', '1.2.3-beta.1'],
        ['hello', 'hello'],
        ['', undefined],
    ])('parseVersion(%j) is %j', (output, version) => {
        expect(parseVersion(output)).toBe(version);
    });
});

describe('AgentRegistry', () => {
    const registry = (dataDir?: string, platform?: NodeJS.Platform) =>
        new AgentRegistry({ discovery: discovery(), dataDir, platform });
    const byId = async (reg: AgentRegistry, id: string) => (await reg.list()).find(info => info.id === id);

    test('an installed native agent is ready with its version and launch line; one that is not is missing and says so', async () => {
        const path = program('cursor-agent', 'cursor 2026.09.01');
        const reg = registry();

        expect(await byId(reg, 'cursor')).toEqual({
            id: 'cursor',
            name: 'Cursor',
            gitTextPriority: 2,
            chatTitles: { selected: false },
            imageGeneration: { edits: true, choice: { mode: 'automatic', fallback: null } },
            custom: false,
            enabled: true,
            status: 'ready',
            path,
            version: '2026.09.01',
            launch: 'cursor-agent --trust acp',
            login: 'cursor-agent login',
            settings: [
                expect.objectContaining({ id: 'commitMessage', value: false }),
                expect.objectContaining({ id: 'promptSuggestions', value: true }),
            ],
            permissions: GENERIC_PERMISSIONS,
        });
        expect(await byId(reg, 'opencode')).toMatchObject({
            status: 'missing',
            detail: expect.stringContaining('no `opencode` command was found'),
            launch: 'opencode acp',
        });
    });

    test('a provider that is only a spec is a working agent: found, started and kept apart from the others, with no change to the registry', async () => {
        const path = program('plain-agent', 'plain 1.0.0');
        const reg = new AgentRegistry({
            discovery: discovery(),
            providers: [
                {
                    spec: {
                        id: 'plain',
                        name: 'Plain',
                        programs: ['plain-agent'],
                        launch: { kind: 'binary', args: ['--acp'] },
                        login: 'plain-agent login',
                    },
                },
            ],
        });

        expect(await reg.list()).toEqual([
            {
                id: 'plain',
                name: 'Plain',
                custom: false,
                enabled: true,
                status: 'ready',
                path,
                version: '1.0.0',
                launch: 'plain-agent --acp',
                login: 'plain-agent login',
                settings: [expect.objectContaining({ id: 'promptSuggestions', value: true })],
                permissions: GENERIC_PERMISSIONS,
            },
        ]);
        expect(await reg.resolve('plain')).toMatchObject({
            ok: true,
            agent: { id: 'plain', command: path, args: ['--acp'], protocol: 'v1' },
        });
        expect(reg.has('plain')).toBe(true);
        expect(reg.has('cursor')).toBe(false);
        expect(() => reg.add({ id: 'plain', name: 'Again', command: 'x', args: [] })).toThrow(AgentRegistryError);
    });

    test('Antigravity persists the telemetry opt-out for new ACP launches', async () => {
        program('agy', '1.6.4');
        const dataDir = join(root, 'antigravity-settings');
        const reg = new AgentRegistry({ discovery: discovery(), dataDir });
        const args = ['acp', '--process-per-session'];
        expect(await reg.resolve('antigravity')).toMatchObject({ ok: true, agent: { args } });

        reg.update('antigravity', { settings: { disableTelemetry: true } });
        const restored = new AgentRegistry({ discovery: discovery(), dataDir });
        const optedOutArgs = [...args, '--disable-telemetry'];
        expect(await restored.resolve('antigravity')).toMatchObject({ ok: true, agent: { args: optedOutArgs } });
        expect(await restored.probeTarget('antigravity')).toMatchObject({ args: optedOutArgs });
        const info = (await restored.list()).find(agent => agent.id === 'antigravity');
        expect(info?.settings).toContainEqual(expect.objectContaining({ id: 'disableTelemetry', value: true }));

        restored.update('antigravity', { settings: { disableTelemetry: false } });
        expect(await restored.resolve('antigravity')).toMatchObject({ ok: true, agent: { args } });
    });

    test('a provider folds its own settings and permission data before user environment overrides', async () => {
        program('policy-agent', 'policy 1.0.0');
        const reg = new AgentRegistry({
            discovery: discovery(),
            providers: [
                {
                    spec: {
                        id: 'policy',
                        name: 'Policy',
                        programs: ['policy-agent'],
                        launch: { kind: 'binary', args: [] },
                        env: { POLICY: 'base', REMOVE: 'base' },
                        sessionMeta: { initial: true },
                        settings: [
                            {
                                id: 'feature',
                                label: 'Feature',
                                description: 'Feature',
                                default: true,
                                effect: () => ({ env: { REMOVE: null }, providerData: 'setting' }),
                            },
                        ],
                        foldEffects: (effects, meta) => ({
                            env: {
                                POLICY: effects
                                    .map(effect => effect.providerData)
                                    .filter(Boolean)
                                    .join(','),
                            },
                            sessionMeta: { ...meta, folded: true },
                        }),
                    },
                    permissions: {
                        presets: [{ id: 'full', description: 'Full' }],
                        apply: () => ({ answer: 'allow', effect: { providerData: 'permission' } }),
                    },
                },
            ],
        });
        const resolve = async () => {
            const result = await reg.resolve('policy');
            if (!result.ok) throw new Error(result.message);
            return result.agent;
        };
        const agent = await resolve();
        expect(agent.env.POLICY).toBe('setting,permission');
        expect(agent.env).not.toHaveProperty('REMOVE');
        expect(agent.sessionMeta).toEqual({ initial: true, folded: true });
        reg.update('policy', { env: { POLICY: 'user', REMOVE: 'restored' } });
        expect((await resolve()).env).toMatchObject({ POLICY: 'user', REMOVE: 'restored' });
    });

    test('the task tools reach an agent through the shell unless its spec says it uses MCP; a custom agent says it in agents.json', () => {
        const reg = registry();

        reg.add({ id: 'mine', name: 'Mine', command: 'my-agent', args: [] });
        reg.add({ id: 'sandboxed', name: 'Sandboxed', command: 'my-other-agent', args: [], taskTools: 'mcp' });

        for (const spec of SPECS) {
            expect(reg.taskChannel(spec.id)).toBe(spec.taskTools ?? 'cli');
        }

        expect(reg.taskChannel('mine')).toBe('cli');
        expect(reg.taskChannel('sandboxed')).toBe('mcp');
        expect(reg.taskChannel('nobody')).toBe('cli');
    });

    test('a custom agent can opt into verified elicitation in its saved properties', async () => {
        program('my-agent', 'agent 1');
        const dataDir = join(root, 'data');
        const reg = registry(dataDir);
        reg.add({ id: 'mine', name: 'Mine', command: 'my-agent', args: [], elicitation: true });
        expect(await registry(dataDir).resolve('mine')).toMatchObject({ ok: true, agent: { elicitation: true } });
        expect(registry(dataDir).questionElicitation('mine')).toBe(true);
        expect(registry(dataDir).questionElicitation('cursor')).toBe(false);
        expect(registry(dataDir).questionElicitation('codex')).toBe(false);
        expect(registry(dataDir).questionElicitation('claude')).toBe(true);
        expect(registry(dataDir).questionElicitation('unknown')).toBeUndefined();
    });

    test('Codex full access uses direct questions while auto and Claude retain elicitation', async () => {
        program('codex', 'codex-cli 0.174.0');
        program('claude', 'Claude Code 2.1.325');
        const reg = registry();
        const resolve = async (id: string) => {
            const result = await reg.resolve(id);
            if (!result.ok) throw new Error(result.message);
            return result.agent;
        };
        reg.update('codex', { permission: 'full' });
        expect(reg.questionElicitation('codex')).toBe(false);
        expect((await resolve('codex')).elicitation).toBeUndefined();
        reg.update('codex', { permission: 'auto' });
        expect(reg.questionElicitation('codex')).toBe(true);
        expect((await resolve('codex')).elicitation).toBe(true);
        reg.update('claude', { permission: 'full' });
        expect(reg.questionElicitation('claude')).toBe(true);
        expect((await resolve('claude')).elicitation).toBe(true);
    });

    test("on macOS a run of Cursor keeps its state in a folder of Clowdy's own (owner only), and Cursor learns that the client can show a model's effort", async () => {
        const cursor = program('cursor-agent', 'cursor 2026.09.01');
        const dataDir = join(root, 'data');
        const resolved = await registry(dataDir, 'darwin').resolve('cursor');
        const folder = join(dataDir, 'agents', 'cursor');

        expect(resolved).toMatchObject({
            ok: true,
            agent: {
                command: cursor,
                args: ['--trust', 'acp'],
                env: { CURSOR_CONFIG_DIR: folder },
                clientMeta: { parameterizedModelPicker: true, subagents: {} },
            },
        });
        // The folder exists before the agent starts; it holds the session history, so only its owner reads it.
        expect(statSync(folder).isDirectory()).toBe(true);
        expect(statSync(folder).mode & 0o777).toBe(0o700);
        // The other agents are never moved, and have nothing to say to `initialize`.
        program('opencode', 'opencode 1.0.0');

        const opencode = (await registry(dataDir, 'darwin').resolve('opencode')) as {
            agent: { env: Record<string, string>; clientMeta?: unknown };
        };

        expect(opencode.agent.env).not.toHaveProperty('CURSOR_CONFIG_DIR');
        expect(opencode.agent).not.toHaveProperty('clientMeta');

        // An agent the person added is a command with arguments and variables, nothing more.
        const reg = registry(dataDir, 'darwin');

        reg.add({ id: 'mine', name: 'Mine', command: program('mine', 'x'), args: [], env: { A: '1' } });

        const mine = (await reg.resolve('mine')) as { agent: { env: Record<string, string>; clientMeta?: unknown } };

        expect(mine.agent.env).toEqual({ A: '1' });
        expect(mine.agent).not.toHaveProperty('clientMeta');
    });

    test("the person's own folder for Cursor wins, and no folder of Clowdy's is made then", async () => {
        program('cursor-agent', 'cursor 2026.09.01');

        const dataDir = join(root, 'data');
        const own = registry(dataDir, 'darwin');

        own.update('cursor', { env: { CURSOR_CONFIG_DIR: '/mine' } });
        expect(await own.resolve('cursor')).toMatchObject({ ok: true, agent: { env: { CURSOR_CONFIG_DIR: '/mine' } } });
        expect(existsSync(join(dataDir, 'agents'))).toBe(false);
    });

    test('Cursor is moved only where that is verified, and only with a data folder of its own', async () => {
        program('cursor-agent', 'cursor 2026.09.01');

        const dataDir = join(root, 'data');
        const envOf = async (reg: AgentRegistry) =>
            ((await reg.resolve('cursor')) as { agent: { env: Record<string, string> } }).agent.env;

        // Windows and Linux are not verified: the login may not survive, so a run keeps the person's own folder there.
        expect(await envOf(registry(dataDir, 'win32'))).not.toHaveProperty('CURSOR_CONFIG_DIR');
        expect(await envOf(registry(dataDir, 'linux'))).not.toHaveProperty('CURSOR_CONFIG_DIR');
        expect(existsSync(join(dataDir, 'agents'))).toBe(false);
        // A bare registry (no data folder) has nowhere to put it.
        expect(await envOf(registry(undefined, 'darwin'))).not.toHaveProperty('CURSOR_CONFIG_DIR');
        // The client capability is for every platform.
        expect(await registry(dataDir, 'win32').resolve('cursor')).toMatchObject({
            ok: true,
            agent: { clientMeta: { parameterizedModelPicker: true } },
        });
    });

    test("only a run makes Cursor's folder: a listing, a read (the account, the models) and the sign-in touch no disk and do not name it", async () => {
        program('cursor-agent', 'cursor 2026.09.01');

        const dataDir = join(root, 'data');
        const reg = registry(dataDir, 'darwin');

        expect(await byId(reg, 'cursor')).toMatchObject({ status: 'ready' });

        const target = await reg.probeTarget('cursor', { HOME: '/h', CURSOR_CONFIG_DIR: '/theirs' });

        // A read is the person\'s own Cursor (nothing in it chooses a model), and the sign-in has to land where their own program and the account read look.
        expect(target?.env).toMatchObject({ CURSOR_CONFIG_DIR: '/theirs' });
        expect(existsSync(join(dataDir, 'agents'))).toBe(false);
        expect((await reg.probeTarget('cursor', { HOME: '/h' }))?.env).not.toHaveProperty('CURSOR_CONFIG_DIR');

        // An override of the agent in agents.json reaches a read the same way, and the account read looks there first.
        reg.update('cursor', { env: { CURSOR_CONFIG_DIR: '/mine' } });
        expect((await reg.probeTarget('cursor', { HOME: '/h' }))?.env).toMatchObject({ CURSOR_CONFIG_DIR: '/mine' });
    });

    test('no provider key of the environment the daemon started with is taken away, and what the person saved for the agent comes after it', async () => {
        program('claude', '2.1.325 (Claude Code)');
        program('codex', 'codex-cli 0.1.0');

        const reg = registry();
        const daemonEnv = {
            HOME: '/h',
            ANTHROPIC_API_KEY: 'sk-a',
            CLAUDE_CODE_OAUTH_TOKEN: 't',
            OPENAI_API_KEY: 'sk-o',
            CODEX_API_KEY: 'sk-c',
        };

        expect((await reg.probeTarget('claude', daemonEnv))?.env).toMatchObject({
            ANTHROPIC_API_KEY: 'sk-a',
            CLAUDE_CODE_OAUTH_TOKEN: 't',
        });
        expect((await reg.probeTarget('codex', daemonEnv))?.env).toMatchObject({
            OPENAI_API_KEY: 'sk-o',
            CODEX_API_KEY: 'sk-c',
        });

        reg.update('claude', {
            env: { ANTHROPIC_API_KEY: 'sk-plan', ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' },
        });
        expect((await reg.probeTarget('claude', daemonEnv))?.env).toMatchObject({
            ANTHROPIC_API_KEY: 'sk-plan',
            ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
        });
    });

    test('a folder that cannot be made fails the run with a message instead of throwing, and breaks neither the listing nor a read', async () => {
        const cursor = program('cursor-agent', 'cursor 2026.09.01');
        const dataDir = join(root, 'data');

        mkdirSync(dataDir);
        // `agents` is a file, so nothing can be made under it.
        writeFileSync(join(dataDir, 'agents'), 'not a folder');

        const reg = registry(dataDir, 'darwin');
        const resolved = await reg.resolve('cursor');

        expect(resolved).toEqual({
            ok: false,
            message: expect.stringContaining(`could not make ${join(dataDir, 'agents', 'cursor')}`),
        });
        // Starting on the person\'s own folder instead would change their default model, which is what the folder is for.
        expect(await byId(reg, 'cursor')).toMatchObject({ status: 'ready', path: cursor });
        expect((await reg.probeTarget('cursor'))?.program).toBe(cursor);
    });

    test("Claude Code starts through its official adapter on the user's own claude, with the cautions of its profile", async () => {
        const claude = program('claude', '2.1.325 (Claude Code)');
        const reg = registry();

        expect(await byId(reg, 'claude')).toMatchObject({
            id: 'claude',
            name: 'Claude Code',
            gitTextPriority: 1,
            chatTitles: { selected: false },
            custom: false,
            enabled: true,
            status: 'ready',
            path: claude,
            version: '2.1.325',
            launch: `bun x --bun ${pinned('claude')}`,
            fetches: pinned('claude'),
            login: 'claude auth login',
            canCompact: true,
            promptCacheTtlMs: 60 * 60_000,
            settings: expect.any(Array),
            permissions: expect.any(Object),
        });

        // Smart approval asks, so Clowdy's own command is let through; Full access, the default, asks nothing and needs no rule.
        reg.setGlobalPermission('auto');

        const resolved = await reg.resolve('claude');

        expect(resolved).toMatchObject({
            ok: true,
            agent: { command: process.execPath, args: ['x', '--bun', pinned('claude')] },
        });
        expect(resolved.ok && resolved.agent.env).toMatchObject({
            CLAUDE_CODE_EXECUTABLE: claude,
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        });
        expect(resolved.ok && resolved.agent.sessionMeta).toEqual({
            claudeCode: {
                options: {
                    disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'],
                    allowedTools: ['Bash(clowdy:*)'],
                },
            },
        });
        expect(resolved.ok && resolved.agent.permission).toEqual({ preset: 'auto', mode: 'auto', answer: 'ask' });
    });

    describe('settings', () => {
        const settingsOf = async (reg: AgentRegistry, id = 'claude') =>
            Object.fromEntries(((await byId(reg, id))?.settings ?? []).map(setting => [setting.id, setting.value]));
        const start = async (reg: AgentRegistry, id = 'claude') => {
            const resolved = await reg.resolve(id);

            if (!resolved.ok) {
                throw new Error(resolved.message);
            }

            return resolved.agent;
        };

        test('global switches reach supported agents and keep Claude workflow disabled', async () => {
            program('claude', '2.1.325');
            program('codex', 'codex-cli 0.166.0');
            const reg = registry();
            reg.setSharedSetting('subagents', false);
            reg.setSharedSetting('promptSuggestions', false);
            const claude = await start(reg);
            const codex = await start(reg, 'codex');
            expect(claude.promptSuggestions).toBe(false);
            expect(claude.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBe('false');
            expect(claude.sessionMeta).toMatchObject({
                claudeCode: {
                    options: {
                        disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow', 'Agent', 'Task', 'ListAgents'],
                    },
                },
            });
            expect(JSON.parse(codex.env.CODEX_CONFIG!)).toMatchObject({
                'agents.enabled': false,
                'features.multi_agent_v2': false,
            });
            expect(codex.promptSuggestions).toBe(false);
        });

        test.each([true, false])('native workflows remain independent when subagents are %s', async subagents => {
            program('claude', '2.1.325');
            const dataDir = join(root, 'native-workflows');
            const reg = registry(dataDir);
            reg.setSharedSetting('subagents', subagents);
            reg.setSharedSetting('nativeWorkflows', true);
            const agent = await start(reg);
            const tools = (agent.sessionMeta as { claudeCode: { options: { disallowedTools: string[] } } }).claudeCode
                .options.disallowedTools;
            expect(tools).not.toContain('Workflow');
            expect(tools.includes('Agent')).toBe(!subagents);
            expect(tools).toContain('AskUserQuestion');
            expect(tools).toContain('ExitPlanMode');
            expect(await settingsOf(registry(dataDir))).toMatchObject({ nativeWorkflows: true, subagents });
        });

        test('Claude Code lists its settings at their defaults, and the defaults are what a run gets today', async () => {
            program('claude', '2.1.325 (Claude Code)');

            const reg = registry();

            expect(await settingsOf(reg)).toEqual({
                memory: false,
                connectors: false,
                chrome: true,
                nativeWorkflows: false,
                subagents: true,
                artifacts: false,
                commitMessage: false,
                promptSuggestions: true,
            });
            expect((await byId(reg, 'claude'))?.settings?.[0]).toMatchObject({
                id: 'memory',
                default: false,
                label: expect.any(String),
                description: expect.any(String),
            });

            const agent = await start(reg);

            // The CLAUDE.md of the project's other folders is read in every run, whatever the settings.
            expect(agent.env).toMatchObject({
                ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
                CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
                CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
            });
            expect(agent.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_1M_CONTEXT');
            expect(agent.env).toMatchObject({ CLAUDE_CODE_ARTIFACT: '0' });
            expect(agent.env).not.toHaveProperty('CODEX_CONFIG');
            // Full access is what a run gets until the person chooses another, and it needs no rule for Clowdy's own command.
            expect(agent.sessionMeta).toEqual({
                claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'] } },
            });
        });

        test.each([true, false])('ignores the old workflow setting %s after restart', async workflows => {
            program('claude', '2.1.325 (Claude Code)');
            const dataDir = join(root, 'legacy');
            mkdirSync(dataDir);
            writeFileSync(
                join(dataDir, 'agents.json'),
                JSON.stringify({ agents: [], overrides: { claude: { settings: { workflows } } } })
            );
            const reg = new AgentRegistry({ discovery: discovery(), dataDir });
            expect(await settingsOf(reg)).not.toHaveProperty('workflows');
            const meta = (await start(reg)).sessionMeta as { claudeCode: { options: { disallowedTools: string[] } } };

            expect(meta.claudeCode.options.disallowedTools).toContain('Workflow');
            expect(() => reg.update('claude', { settings: { workflows: true } })).toThrow();
        });

        test('disabling Claude Code prompt predictions prevents native generation on the next session', async () => {
            program('claude', '2.1.325 (Claude Code)');
            const reg = registry();
            reg.update('claude', { settings: { promptSuggestions: false } });
            const agent = await start(reg);
            expect({ enabled: agent.promptSuggestions, env: agent.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION }).toEqual({
                enabled: false,
                env: 'false',
            });
        });

        test('a setting turned on or off changes the environment and the tools the agent starts with', async () => {
            program('claude', '2.1.325 (Claude Code)');

            const reg = registry();

            reg.update('claude', {
                settings: {
                    memory: true,
                    connectors: true,
                    chrome: false,
                    subagents: false,
                    artifacts: true,
                },
            });

            expect(await settingsOf(reg)).toEqual({
                memory: true,
                connectors: true,
                chrome: false,
                nativeWorkflows: false,
                subagents: false,
                artifacts: true,
                commitMessage: false,
                promptSuggestions: true,
            });

            const agent = await start(reg);

            expect(agent.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
            expect(agent.env).not.toHaveProperty('ENABLE_CLAUDEAI_MCP_SERVERS');
            expect(agent.env).toMatchObject({
                CLAUDE_CODE_ARTIFACT: '1',
                CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '3',
            });
            expect(agent.sessionMeta).toEqual({
                claudeCode: {
                    options: {
                        extraArgs: { 'no-chrome': null },
                        disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow', 'Agent', 'Task', 'ListAgents'],
                    },
                },
            });

            // A change names only what it changes.
            reg.update('claude', { settings: { memory: false } });

            expect(await settingsOf(reg)).toEqual({
                memory: false,
                connectors: true,
                chrome: false,
                nativeWorkflows: false,
                subagents: false,
                artifacts: true,
                commitMessage: false,
                promptSuggestions: true,
            });
            reg.update('claude', { settings: { chrome: true } });
            expect((await start(reg)).sessionMeta).toEqual({
                claudeCode: {
                    options: {
                        disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow', 'Agent', 'Task', 'ListAgents'],
                    },
                },
            });
        });

        test('a context limit reaches each agent in its own way, survives a restart, and Auto leaves it to the agent', async () => {
            program('claude', '2.1.358 (Claude Code)');
            program('codex', 'codex-cli 0.180.0');
            program('agy', '1.6.5');
            const dataDir = join(root, 'limits');
            const started = async (id: string) => {
                const found = await registry(dataDir).resolve(id);
                if (!found.ok) throw new Error(found.message);
                return found.agent;
            };
            const reg = registry(dataDir);

            // Nobody chose: Claude Code gets Clowdy's default, the others decide themselves.
            expect((await byId(reg, 'claude'))?.contextLimit).toEqual({
                value: 500_000,
                default: 500_000,
                options: CONTEXT_LIMITS,
            });
            expect((await started('claude')).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('500000');
            expect((await byId(reg, 'codex'))?.contextLimit).toMatchObject({ value: 'auto', default: 'auto' });
            expect((await started('codex')).env.CODEX_CONFIG).not.toContain('model_context_window');
            expect((await started('antigravity')).env).not.toHaveProperty('AGY_CLI_AUTO_COMPACT_OVERRIDE');

            for (const id of ['claude', 'codex', 'antigravity']) reg.update(id, { contextLimit: 450_000 });

            expect((await byId(registry(dataDir), 'claude'))?.contextLimit?.value).toBe(450_000);
            expect((await started('claude')).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('450000');
            expect(JSON.parse((await started('codex')).env.CODEX_CONFIG!)).toMatchObject({
                model_context_window: 500_000,
                model_auto_compact_token_limit: 450_000,
            });
            expect((await started('antigravity')).env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('450000');
            expect((await started('codex')).contextLimit).toBe(450_000);

            // The person's own variables win, and the context gauge must not show a limit the agent was not given.
            reg.update('codex', { env: { CODEX_CONFIG: '{"model":"x"}' } });
            reg.update('antigravity', { env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '800000' } });
            expect(await started('codex')).not.toHaveProperty('contextLimit');
            expect(await started('antigravity')).not.toHaveProperty('contextLimit');

            reg.update('claude', { contextLimit: 'auto' });
            expect(await started('claude')).not.toHaveProperty('contextLimit');
            expect((await started('claude')).env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
            expect(() => reg.update('claude', { contextLimit: 123 })).toThrow('no context limit');
            expect(() => reg.update('cursor', { contextLimit: 450_000 })).toThrow('no context limit');
        });

        test('the old 1M switch turned off becomes a 200K limit once, and Auto then stays', async () => {
            program('claude', '2.1.358 (Claude Code)');
            const dataDir = join(root, 'long-context');
            mkdirSync(dataDir);
            writeFileSync(
                join(dataDir, 'agents.json'),
                JSON.stringify({ agents: [], overrides: { claude: { settings: { longContext: false } } } })
            );
            const reg = registry(dataDir);

            expect((await byId(reg, 'claude'))?.contextLimit?.value).toBe(200_000);
            expect((await start(reg)).env).not.toHaveProperty('CLAUDE_CODE_DISABLE_1M_CONTEXT');

            reg.update('claude', { contextLimit: 'auto' });
            expect((await byId(registry(dataDir), 'claude'))?.contextLimit?.value).toBe('auto');
        });

        test("a role's denial of Claude Code tools only adds to what its settings and the catalog deny, and only Claude Code can apply one", async () => {
            program('claude', '2.1.325 (Claude Code)');

            const reg = registry();

            reg.update('claude', { settings: { chrome: false, subagents: false } });

            const agent = await start(reg);
            const before = structuredClone(agent.sessionMeta);

            expect(agent.denyNativeTools?.(agent.sessionMeta, ['Agent', 'Bash', 'Edit'])).toEqual({
                claudeCode: {
                    options: {
                        extraArgs: { 'no-chrome': null },
                        disallowedTools: [
                            'AskUserQuestion',
                            'ExitPlanMode',
                            'Workflow',
                            'Agent',
                            'Task',
                            'ListAgents',
                            'Bash',
                            'Edit',
                        ],
                    },
                },
            });
            // The resolved agent, which other runs share, is not changed.
            expect(agent.sessionMeta).toEqual(before);
            expect(SPECS.filter(spec => spec.denyNativeTools).map(spec => spec.id)).toEqual(['claude']);
        });

        test("Claude Artifacts is stated off, so a variable the person's own shell sets does not turn it on", async () => {
            program('claude', '2.1.325 (Claude Code)');

            const { env } = await start(registry());

            expect(buildAgentEnv({ daemonEnv: { CLAUDE_CODE_ARTIFACT: '1' }, path: bin, set: env })).toMatchObject({
                CLAUDE_CODE_ARTIFACT: '0',
            });
        });

        test('Codex applies memory, sub-agent, and native computer use settings in one session config', async () => {
            program('codex', 'codex-cli 0.166.0');

            const reg = registry();

            expect(await settingsOf(reg, 'codex')).toEqual({
                memory: false,
                subagents: true,
                nativeComputerUse: false,
                commitMessage: false,
                promptSuggestions: true,
            });

            // Memory is stated both ways, so a feature the person turned on in their own Codex does not reach a run that has it off.
            expect(JSON.parse((await start(reg, 'codex')).env.CODEX_CONFIG ?? 'null')).toEqual({
                'features.memories': false,
                'memories.use_memories': false,
                'memories.generate_memories': false,
                'plugins.unified-computer-use@openai-bundled.enabled': false,
            });

            reg.update('codex', { settings: { memory: true, subagents: false, nativeComputerUse: true } });

            expect(await settingsOf(reg, 'codex')).toEqual({
                memory: true,
                subagents: false,
                nativeComputerUse: true,
                commitMessage: false,
                promptSuggestions: true,
            });
            expect(JSON.parse((await start(reg, 'codex')).env.CODEX_CONFIG ?? 'null')).toEqual({
                'features.memories': true,
                'memories.use_memories': true,
                'memories.generate_memories': true,
                'agents.enabled': false,
                'features.multi_agent_v2': false,
                'plugins.unified-computer-use@openai-bundled.enabled': true,
            });

            // The variables the person set for the agent win over the ones its settings made.
            reg.update('codex', { env: { CODEX_CONFIG: '{"model":"x"}' } });

            expect((await start(reg, 'codex')).env.CODEX_CONFIG).toBe('{"model":"x"}');
        });

        test('no provider has a switch for chat titles, and an old stored one is ignored without a word', async () => {
            program('claude', '2.1.325 (Claude Code)');
            program('codex', 'codex-cli 0.166.0');

            const dataDir = join(root, 'old-chat-titles');
            const warn = console.warn;
            const warned: unknown[][] = [];

            mkdirSync(dataDir);
            writeFileSync(
                join(dataDir, 'agents.json'),
                JSON.stringify({
                    agents: [],
                    overrides: {
                        claude: { settings: { chatTitle: false, memory: true } },
                        codex: { settings: { chatTitle: true } },
                        opencode: { settings: { chatTitle: false } },
                        hermes: { settings: { chatTitle: true } },
                    },
                })
            );
            console.warn = (...args) => void warned.push(args);

            try {
                const reg = registry(dataDir);

                for (const info of await reg.list()) {
                    expect(info.settings?.map(setting => setting.id)).not.toContain('chatTitle');
                }

                for (const id of ['claude', 'codex', 'cursor', 'opencode', 'hermes', 'nobody'])
                    expect(reg.setting(id, 'chatTitle')).toBeUndefined();

                // The other values of the same agent are kept, and the old key cannot be set again.
                expect(reg.setting('claude', 'memory')).toBe(true);
                expect(() => reg.update('claude', { settings: { chatTitle: true } })).toThrow(AgentRegistryError);
                expect(warned).toEqual([]);
            } finally {
                console.warn = warn;
            }
        });

        test('the chat title provider is one global choice that a restart keeps, offered to the providers that have a title recipe only', async () => {
            const dataDir = join(root, 'chat-title-provider');
            const reg = registry(dataDir);
            const choice = async (reload = reg) =>
                (await reload.list()).filter(info => info.chatTitles?.selected).map(info => info.id);

            // The first words are the default: nothing leaves the chat's own provider.
            expect(reg.chatTitleProvider()).toBeUndefined();
            expect(reg.chatTitleProviders()).toEqual([
                'claude',
                'codex',
                'grok',
                'cursor',
                'opencode',
                'copilot',
                'hermes',
                'pi',
            ]);
            expect(
                Object.fromEntries(
                    (await reg.list()).map(info => [info.id, info.chatTitles]).filter(([, value]) => value)
                )
            ).toEqual({
                claude: { selected: false },
                codex: { selected: false },
                cursor: { selected: false },
                opencode: { selected: false, ownModel: true },
                copilot: { selected: false },
                grok: { selected: false },
                hermes: { selected: false, ownModel: true },
                pi: { selected: false, ownModel: true },
            });

            reg.setChatTitleProvider('cursor');
            expect(await choice()).toEqual(['cursor']);
            // Nobody else can be chosen, and a refused choice changes nothing.
            expect(() => reg.setChatTitleProvider('antigravity')).toThrow(AgentRegistryError);
            expect(() => reg.setChatTitleProvider('nobody')).toThrow(AgentRegistryError);
            expect(reg.chatTitleProvider()).toBe('cursor');

            const restarted = registry(dataDir);

            expect(restarted.chatTitleProvider()).toBe('cursor');
            expect(await choice(restarted)).toEqual(['cursor']);
            // It is not a switch of any card, and the commit message provider is a choice of its own.
            expect(restarted.setting('cursor', 'commitMessage')).toBe(false);

            restarted.setChatTitleProvider('claude');
            expect(await choice(restarted)).toEqual(['claude']);
            restarted.setChatTitleProvider(null);
            expect(registry(dataDir).chatTitleProvider()).toBeUndefined();
        });

        test('who generates images is one choice that a restart keeps, on the providers that can', async () => {
            const dataDir = join(root, 'image-generation');
            const reg = registry(dataDir);

            expect(reg.imageProviders().map(provider => provider.spec.id)).toEqual(['codex', 'antigravity', 'cursor']);
            expect(reg.imageGeneration()).toEqual({ mode: 'automatic', fallback: null });

            const choice = { mode: 'provider', provider: 'cursor', fallback: 'codex' } as const;
            reg.setImageGeneration(choice);
            const shown = (await registry(dataDir).list()).flatMap(info =>
                info.imageGeneration ? [[info.id, info.imageGeneration]] : []
            );
            expect(Object.fromEntries(shown)).toEqual({
                codex: { edits: true, choice },
                antigravity: { edits: true, choice },
                cursor: { edits: true, choice },
            });

            expect(() => reg.setImageGeneration({ ...choice, fallback: 'cursor' })).toThrow('another agent');
            expect(() => reg.setImageGeneration({ mode: 'automatic', fallback: 'claude' })).toThrow(AgentRegistryError);
            expect(reg.imageGeneration()).toEqual(choice);

            reg.setImageGeneration({ mode: 'off' });
            expect(registry(dataDir).imageGeneration()).toEqual({ mode: 'off' });

            // A provider the file names that cannot generate images any more stays the choice: nobody else is asked in its place.
            writeFileSync(
                join(dataDir, 'agents.json'),
                JSON.stringify({
                    agents: [],
                    imageGeneration: { mode: 'provider', provider: 'claude', fallback: 'gone' },
                })
            );
            expect(registry(dataDir).imageGeneration()).toEqual({
                mode: 'provider',
                provider: 'claude',
                fallback: 'gone',
            });
        });

        test('a stored chat title provider that cannot write titles any more is the first words, without an error', () => {
            const dataDir = join(root, 'stale-chat-title-provider');
            const warn = console.warn;
            const warned: unknown[][] = [];

            mkdirSync(dataDir);
            writeFileSync(
                join(dataDir, 'agents.json'),
                JSON.stringify({ agents: [], overrides: {}, chatTitleProvider: 'antigravity' })
            );
            console.warn = (...args) => void warned.push(args);

            try {
                expect(registry(dataDir).chatTitleProvider()).toBeUndefined();
                expect(warned).toEqual([]);
            } finally {
                console.warn = warn;
            }
        });

        test('Git generation for the built-in providers is off and read by the daemon alone', async () => {
            program('claude', '2.1.325 (Claude Code)');
            program('codex', 'codex-cli 0.166.0');

            const reg = registry();

            expect(reg.setting('codex', 'commitMessage')).toBe(false);
            expect(reg.setting('claude', 'commitMessage')).toBe(false);
            expect(reg.setting('cursor', 'commitMessage')).toBe(false);
            expect(reg.setting('nobody', 'commitMessage')).toBeUndefined();
            expect((await byId(reg, 'claude'))?.settings?.find(setting => setting.id === 'commitMessage')).toEqual({
                id: 'commitMessage',
                label: 'Commit messages',
                labelMessage: { key: expect.any(String) },
                description: 'Send the changed files to Claude Code to write commit messages',
                descriptionMessage: { key: 'daemon_commit_agent', values: { agent: 'Claude Code', note: '' } },
                value: false,
                default: false,
            });
            expect((await byId(reg, 'codex'))?.settings?.find(setting => setting.id === 'commitMessage')).toEqual({
                id: 'commitMessage',
                label: 'Commit messages',
                labelMessage: { key: expect.any(String) },
                description: 'Send the changed files to Codex to write commit messages',
                descriptionMessage: { key: 'daemon_commit_agent', values: { agent: 'Codex', note: '' } },
                value: false,
                default: false,
            });

            const before = await start(reg, 'codex');
            const claudeBefore = await start(reg);

            reg.update('codex', { settings: { commitMessage: true } });
            reg.update('claude', { settings: { commitMessage: true } });
            expect(reg.setting('codex', 'commitMessage')).toBe(true);
            expect(reg.setting('claude', 'commitMessage')).toBe(true);
            // Nothing about it reaches the agents' own runs: they start as they did.
            expect(await start(reg, 'codex')).toEqual(before);
            expect(await start(reg)).toEqual(claudeBefore);
        });

        test('are kept in agents.json, refuse a setting the agent does not have, and give way to the variables the person set', async () => {
            program('claude', '2.1.325 (Claude Code)');

            const dir = mkdtempSync(join(root, 'data-'));
            const reg = registry(dir);

            reg.update('claude', {
                settings: { memory: true, chrome: false },
                env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' },
            });

            expect(() => reg.update('claude', { settings: { nothing: true } })).toThrow('no setting called');
            expect(() => reg.update('cursor', { settings: { memory: true } })).toThrow('no setting called');
            expect(await settingsOf(registry(dir))).toMatchObject({ memory: true, chrome: false });
            const restarted = await start(registry(dir));
            expect(restarted.env).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: 'true' });
            expect(restarted.sessionMeta).toMatchObject({
                claudeCode: { options: { extraArgs: { 'no-chrome': null } } },
            });
            expect((await byId(registry(dir), 'claude'))?.overrides).toEqual({
                env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' },
            });
            expect((await byId(reg, 'cursor'))?.settings).toEqual([
                expect.objectContaining({ id: 'commitMessage', value: false }),
                expect.objectContaining({ id: 'promptSuggestions', value: true }),
            ]);
        });
    });

    describe('permission presets', () => {
        const start = async (reg: AgentRegistry, id: string) => {
            const resolved = await reg.resolve(id);

            if (!resolved.ok) {
                throw new Error(resolved.message);
            }

            return resolved.agent;
        };
        const names = (permissions: { presets: { id: string }[] } | undefined) =>
            permissions?.presets.map(preset => preset.id);

        test("every agent lists the presets its provider declares, in the same names; an agent with no declaration, a custom one included, has the client's pair", async () => {
            program('claude', '2.1.325 (Claude Code)');
            program('codex', 'codex-cli 0.166.0');

            const reg = registry();

            reg.add({ id: 'mine', name: 'Mine', command: 'my-agent', args: [] });

            const claude = (await byId(reg, 'claude'))?.permissions;

            expect(names(claude)).toEqual(['ask', 'accept-edits', 'auto', 'full']);
            expect(claude?.presets.map(preset => preset.name)).toEqual([
                'Ask for approval',
                'Accept edits',
                'Smart approval',
                'Full access',
            ]);
            expect(claude).toMatchObject({ global: 'full', effective: 'full' });
            expect(claude?.value).toBeUndefined();
            expect(names((await byId(reg, 'codex'))?.permissions)).toEqual(['ask', 'accept-edits', 'auto', 'full']);
            expect((await byId(reg, 'codex'))?.permissions).toMatchObject({ global: 'full', effective: 'full' });
            expect((await byId(reg, 'cursor'))?.permissions).toEqual(GENERIC_PERMISSIONS);
            expect((await byId(reg, 'mine'))?.permissions).toEqual(GENERIC_PERMISSIONS);
        });

        test('with no choice an agent runs on Full access, and on the global choice once the person sets one, where the agent has it', async () => {
            program('claude', '2.1.325 (Claude Code)');
            program('codex', 'codex-cli 0.166.0');

            const reg = registry();

            reg.add({ id: 'mine', name: 'Mine', command: program('my-agent', 'mine 1.0'), args: [] });

            expect(reg.globalPermission()).toBe('full');

            const claude = await start(reg, 'claude');

            expect(claude.permission).toEqual({ preset: 'full', mode: 'bypassPermissions', answer: 'allow' });
            expect(claude.sessionMeta).toEqual({
                claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'] } },
            });
            expect((await start(reg, 'codex')).permission).toEqual({
                preset: 'full',
                mode: 'agent-full-access',
                answer: 'allow',
            });
            // No mode to send, and Clowdy allows what the agent asks.
            expect((await start(reg, 'mine')).permission).toEqual({ preset: 'full', answer: 'allow' });

            reg.setGlobalPermission('auto');

            const auto = await start(reg, 'claude');

            expect(auto.permission).toEqual({ preset: 'auto', mode: 'auto', answer: 'ask' });
            expect(auto.sessionMeta).toEqual({
                claudeCode: {
                    options: {
                        disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'],
                        allowedTools: ['Bash(clowdy:*)'],
                    },
                },
            });
            expect((await start(reg, 'codex')).permission).toEqual({ preset: 'auto', mode: 'agent', answer: 'ask' });
            // The client's pair has no Smart approval: such an agent runs on Full access, and says so.
            expect((await start(reg, 'mine')).permission).toEqual({ preset: 'full', answer: 'allow' });
            expect((await byId(reg, 'mine'))?.permissions).toMatchObject({ global: 'auto', effective: 'full' });
            expect((await byId(reg, 'claude'))?.permissions).toMatchObject({ global: 'auto', effective: 'auto' });
            expect((await byId(reg, 'claude'))?.permissions?.value).toBeUndefined();

            reg.setGlobalPermission('ask');

            expect((await start(reg, 'mine')).permission).toEqual({ preset: 'ask', answer: 'ask' });
            expect((await start(reg, 'claude')).permission).toEqual({ preset: 'ask', mode: 'default', answer: 'ask' });
        });

        test('an agent the person chose a preset for keeps it whatever the global choice is, and `null` hands it back to the global one', async () => {
            program('claude', '2.1.325 (Claude Code)');
            program('codex', 'codex-cli 0.166.0');

            const reg = registry();

            reg.update('claude', { permission: 'accept-edits' });
            reg.setGlobalPermission('ask');

            expect((await start(reg, 'claude')).permission).toMatchObject({ preset: 'accept-edits' });
            expect((await byId(reg, 'claude'))?.permissions).toMatchObject({
                value: 'accept-edits',
                global: 'ask',
                effective: 'accept-edits',
            });
            expect((await start(reg, 'codex')).permission).toMatchObject({ preset: 'ask' });

            reg.update('claude', { permission: null });

            expect((await start(reg, 'claude')).permission).toMatchObject({ preset: 'ask' });
        });

        test('the global choice includes Accept edits, and is kept in agents.json unless it is Full access', async () => {
            const dir = mkdtempSync(join(root, 'data-'));
            const reg = registry(dir);

            reg.setGlobalPermission('accept-edits');
            expect(registry(dir).globalPermission()).toBe('accept-edits');

            reg.setGlobalPermission('auto');

            expect(registry(dir).globalPermission()).toBe('auto');

            reg.setGlobalPermission('full');

            expect(JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8'))).not.toHaveProperty('permission');
            expect(registry(dir).globalPermission()).toBe('full');

            // Written by hand: an unknown value counts as none.
            writeFileSync(join(dir, 'agents.json'), JSON.stringify({ permission: 'unknown' }));

            expect(registry(dir).globalPermission()).toBe('full');
        });

        test("a chosen preset gives the start the mode and the answer of the provider's plan; Claude's presets that ask let Clowdy's own command through", async () => {
            program('claude', '2.1.325 (Claude Code)');
            program('codex', 'codex-cli 0.166.0');

            const reg = registry();

            reg.update('claude', { permission: 'auto' });
            reg.update('codex', { permission: 'full' });

            const claude = await start(reg, 'claude');

            expect(claude.permission).toEqual({ preset: 'auto', mode: 'auto', answer: 'ask' });
            expect(claude.sessionMeta).toEqual({
                claudeCode: {
                    options: {
                        disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'],
                        allowedTools: ['Bash(clowdy:*)'],
                    },
                },
            });
            expect((await byId(reg, 'claude'))?.permissions?.value).toBe('auto');
            expect((await start(reg, 'codex')).permission).toEqual({
                preset: 'full',
                mode: 'agent-full-access',
                answer: 'allow',
            });

            reg.update('claude', { permission: 'full' });

            const full = await start(reg, 'claude');

            expect(full.permission).toEqual({ preset: 'full', mode: 'bypassPermissions', answer: 'allow' });
            expect(full.sessionMeta).toEqual({
                claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'] } },
            });
        });

        test("a custom agent on the client's pair is answered by Clowdy and sent no mode", async () => {
            const reg = registry();

            reg.add({ id: 'mine', name: 'Mine', command: program('my-agent', 'mine 1.0'), args: [] });
            reg.update('mine', { permission: 'ask' });

            expect((await start(reg, 'mine')).permission).toEqual({ preset: 'ask', answer: 'ask' });
        });

        test('a preset the agent does not offer is refused, `null` goes back to the global choice, and a change of something else keeps the choice', async () => {
            program('claude', '2.1.325 (Claude Code)');

            const reg = registry();

            expect(() => reg.update('cursor', { permission: 'auto' })).toThrow('Cursor has no preset called "auto"');
            expect(() => reg.update('nobody', { permission: 'ask' })).toThrow(AgentRegistryError);

            reg.update('claude', { permission: 'accept-edits' });
            reg.update('claude', { settings: { memory: true } });

            expect((await byId(reg, 'claude'))?.permissions?.value).toBe('accept-edits');

            reg.update('claude', { permission: null });

            expect((await byId(reg, 'claude'))?.permissions?.value).toBeUndefined();
            expect((await start(reg, 'claude')).permission).toEqual({
                preset: 'full',
                mode: 'bypassPermissions',
                answer: 'allow',
            });
        });

        test('are kept in agents.json; a value that is not a preset, or that the agent no longer offers, is ignored', async () => {
            program('claude', '2.1.325 (Claude Code)');

            const dir = mkdtempSync(join(root, 'data-'));

            registry(dir).update('claude', { permission: 'accept-edits' });

            expect((await byId(registry(dir), 'claude'))?.permissions?.value).toBe('accept-edits');

            program('cursor-agent', '2026.11.13');

            writeFileSync(
                join(dir, 'agents.json'),
                JSON.stringify({ overrides: { claude: { permission: 'sandbox' }, cursor: { permission: 'auto' } } })
            );

            const reloaded = registry(dir);

            expect((await byId(reloaded, 'claude'))?.permissions?.value).toBeUndefined();
            // Written by hand, or left from a provider that offered more: shown as unchosen and not applied.
            expect((await byId(reloaded, 'cursor'))?.permissions?.value).toBeUndefined();
            expect((await start(reloaded, 'claude')).permission).toEqual({
                preset: 'full',
                mode: 'bypassPermissions',
                answer: 'allow',
            });
            expect((await start(reloaded, 'cursor')).permission).toEqual({ preset: 'full', answer: 'allow' });
        });

        test('a provider declares its own presets and what they do, and the registry, the engine and the protocol need no change for it', async () => {
            const path = program('stub-agent', 'stub 1.0.0');
            const reg = new AgentRegistry({
                discovery: discovery(),
                providers: [
                    {
                        spec: {
                            id: 'stub',
                            name: 'Stub',
                            programs: ['stub-agent'],
                            launch: { kind: 'binary', args: ['--acp'] },
                        },
                        permissions: {
                            presets: [
                                { id: 'accept-edits', description: 'Stub edits files' },
                                { id: 'auto', description: 'Stub decides' },
                            ],
                            apply: preset => ({
                                mode: preset === 'auto' ? 'smart' : 'files',
                                effect: { env: { STUB_PERMISSIONS: preset } },
                                answer: 'ask',
                            }),
                        },
                    },
                ],
            });

            expect((await reg.list())[0]?.permissions).toEqual({
                presets: [
                    {
                        id: 'accept-edits',
                        name: 'Accept edits',
                        nameMessage: { key: 'daemon_permission_accept_edits' },
                        description: 'Stub edits files',
                    },
                    {
                        id: 'auto',
                        name: 'Smart approval',
                        nameMessage: { key: 'daemon_permission_auto' },
                        description: 'Stub decides',
                    },
                ],
                global: 'full',
                // The provider offers no Full access, so an agent that follows the global choice gets the first it offers.
                effective: 'accept-edits',
            });
            expect(() => reg.update('stub', { permission: 'full' })).toThrow('Stub has no preset called "full"');

            // No choice and no preset to follow: the provider's first, with its mode and environment.
            const untouched = await start(reg, 'stub');

            expect(untouched.permission).toEqual({ preset: 'accept-edits', mode: 'files', answer: 'ask' });
            expect(untouched.env).toMatchObject({ STUB_PERMISSIONS: 'accept-edits' });

            reg.update('stub', { permission: 'auto' });

            const agent = await start(reg, 'stub');

            expect(agent.permission).toEqual({ preset: 'auto', mode: 'smart', answer: 'ask' });
            expect(agent.env).toMatchObject({ STUB_PERMISSIONS: 'auto' });
            expect(agent.command).toBe(path);
        });

        test('the variables the person set win over what a preset sets', async () => {
            program('codex', 'codex-cli 0.166.0');

            const reg = new AgentRegistry({
                discovery: discovery(),
                providers: [
                    {
                        spec: { id: 'stub', name: 'Stub', programs: ['codex'], launch: { kind: 'binary', args: [] } },
                        permissions: {
                            presets: [{ id: 'ask', description: 'x' }],
                            apply: () => ({ effect: { env: { STUB_MODE: 'preset' } }, answer: 'ask' }),
                        },
                    },
                ],
            });

            reg.update('stub', { permission: 'ask', env: { STUB_MODE: 'person' } });

            expect((await start(reg, 'stub')).env).toMatchObject({ STUB_MODE: 'person' });
        });

        test('what a preset sets wins over what a setting sets, and the default preset sets it too', async () => {
            program('codex', 'codex-cli 0.166.0');

            const reg = new AgentRegistry({
                discovery: discovery(),
                providers: [
                    {
                        spec: {
                            id: 'stub',
                            name: 'Stub',
                            programs: ['codex'],
                            launch: { kind: 'binary', args: [] },
                            settings: [
                                {
                                    id: 'on',
                                    label: 'On',
                                    description: 'x',
                                    default: true,
                                    effect: () => ({ env: { STUB_MODE: 'setting', STUB_SETTING: '1' } }),
                                },
                            ],
                        },
                        permissions: {
                            presets: [{ id: 'ask', description: 'x' }],
                            apply: () => ({ effect: { env: { STUB_MODE: 'preset' } }, answer: 'ask' }),
                        },
                    },
                ],
            });

            // Nothing chosen: the default preset's effect comes after the setting's, and the setting's other variables stay.
            expect((await start(reg, 'stub')).env).toMatchObject({ STUB_MODE: 'preset', STUB_SETTING: '1' });
        });
    });

    test('an adapter agent needs its program and a Bun to fetch the adapter; both are named when one is missing', async () => {
        const codex = program('codex', 'codex-cli 0.166.0');
        let bun: string | undefined;
        const reg = new AgentRegistry({ discovery: discovery(), runtime: async () => bun });

        expect(await byId(reg, 'codex')).toMatchObject({
            status: 'needs-runtime',
            path: codex,
            detail: expect.stringContaining('bun x'),
            fetches: pinned('codex'),
        });

        bun = program('bun', '1.4.0');
        reg.refresh();

        expect(await byId(reg, 'codex')).toMatchObject({ status: 'ready', version: '0.166.0', canCompact: true });
        expect(await byId(reg, 'claude')).toMatchObject({ status: 'missing' });
    });

    test('an agent reports the parts of a role context policy it applies', async () => {
        program('codex', 'codex-cli 0.174.0');
        program('claude', '2.1.335 (Claude Code)');
        const reg = registry();

        expect((await byId(reg, 'codex'))?.roleContext).toEqual({
            skillCatalog: true,
            mcpServers: true,
            note: expect.stringContaining('config.toml'),
        });
        expect((await byId(reg, 'claude'))?.roleContext).toEqual({ skillCatalog: true, mcpServers: true });
        expect(await byId(reg, 'cursor')).not.toHaveProperty('roleContext');
    });

    test("an agent's provider declares how long it keeps a cached prompt, and an agent whose provider does not say reports none", async () => {
        const reg = registry();

        expect(await byId(reg, 'claude')).toMatchObject({ promptCacheTtlMs: 60 * 60_000 });
        expect(await byId(reg, 'codex')).toMatchObject({ promptCacheTtlMs: 30 * 60_000 });
        expect(await byId(reg, 'cursor')).not.toHaveProperty('promptCacheTtlMs');
    });

    test("an adapter starts through the daemon's own Bun (`bun x --bun`) with the user's own program, and without optional dependencies", async () => {
        const codex = program('codex', 'x');
        const resolved = await registry().resolve('codex');

        expect(resolved).toMatchObject({
            ok: true,
            agent: { command: process.execPath, args: ['x', '--bun', pinned('codex')] },
        });
        expect(resolved.ok && resolved.agent.env).toMatchObject({ CODEX_PATH: codex, npm_config_omit: 'optional' });
        expect(resolved.ok && resolved.agent.withoutQuestionTool?.({})).toHaveProperty('CODEX_CONFIG');
    });

    test('Pi uses the discovered executable and offers no unsupported approval preset', async () => {
        const pi = program('pi', '1.7.0');
        const reg = registry();

        expect(await byId(reg, 'pi')).toMatchObject({
            status: 'ready',
            permissions: { global: 'full', effective: 'full', presets: [{ id: 'full' }] },
        });
        expect(await reg.resolve('pi')).toMatchObject({
            ok: true,
            agent: {
                command: process.execPath,
                args: ['x', '--bun', 'pi-acp@0.0.35'],
                env: { PI_ACP_PI_COMMAND: pi },
                permission: { preset: 'full', answer: 'ask' },
            },
        });
        const resolved = await reg.resolve('pi');
        expect(
            resolved.ok &&
                resolved.agent.cancelPermissionRequest?.({
                    toolCall: { toolCallId: 'pi-ui-choice', rawInput: { method: 'select' } },
                    options: [],
                })
        ).toBe(true);
    });

    test('a path the user chose replaces the search, and a switch turns an agent off', async () => {
        const chosen = program('my-opencode', 'x');
        const reg = registry();

        reg.update('opencode', { path: chosen });
        expect(await reg.resolve('opencode')).toMatchObject({ ok: true, agent: { command: chosen, args: ['acp'] } });

        reg.update('opencode', { enabled: false });
        expect(await byId(reg, 'opencode')).toMatchObject({ status: 'disabled', enabled: false });
        expect(await reg.resolve('opencode')).toEqual({ ok: false, message: 'OpenCode is switched off in Clowdy' });
    });

    test('a custom agent is any command, kept in agents.json across restarts', async () => {
        const dataDir = join(root, 'data');
        const tool = program('my-agent', '3.0');
        const reg = registry(dataDir);

        reg.add({ id: 'mine', name: 'Mine', command: 'my-agent', args: ['--acp'], env: { A: '1' } });
        reg.update('mine', { env: { B: '2' } });

        expect(await byId(reg, 'mine')).toMatchObject({
            custom: true,
            status: 'ready',
            path: tool,
            version: '3.0',
            launch: 'my-agent --acp',
        });
        expect(await reg.resolve('mine')).toMatchObject({
            ok: true,
            agent: { command: tool, args: ['--acp'], env: { A: '1', B: '2' } },
        });
        expect(reg.has('mine')).toBe(true);

        const again = registry(dataDir);

        expect(again.has('mine')).toBe(true);
        expect(await again.resolve('mine')).toMatchObject({ ok: true });

        again.remove('mine');

        expect(registry(dataDir).has('mine')).toBe(false);
        expect(JSON.parse(readFileSync(join(dataDir, 'agents.json'), 'utf8'))).toEqual({ agents: [], overrides: {} });
    });

    test('adding checks the id and refuses a clash with a built-in agent, fake, or an earlier one', () => {
        const reg = registry();
        const agent = { name: 'X', command: 'x', args: [] };

        expect(() => reg.add({ ...agent, id: 'Bad Id' })).toThrow(AgentRegistryError);
        expect(() => reg.add({ ...agent, id: 'claude' })).toThrow(/already exists/);
        expect(() => reg.add({ ...agent, id: 'fake' })).toThrow(/already exists/);
        expect(() => reg.add({ ...agent, id: 'ok', command: ' ' })).toThrow(/name and a command/);

        reg.add({ ...agent, id: 'ok' });

        expect(() => reg.add({ ...agent, id: 'ok' })).toThrow(/already exists/);
        expect(() => reg.remove('claude')).toThrow(/built in/);
        expect(() => reg.remove('nobody')).toThrow(/no custom agent/);
        expect(() => reg.update('nobody', { enabled: false })).toThrow(/no agent/);
    });

    test('a damaged agents.json is ignored, with a warning, and does not stop the daemon', async () => {
        const dataDir = join(root, 'data');

        mkdirSync(dataDir);
        writeFileSync(join(dataDir, 'agents.json'), '{ nope');

        const warn = console.warn;
        const warnings: string[] = [];

        console.warn = (message: string) => void warnings.push(message);

        try {
            expect(registry(dataDir).has('claude')).toBe(true);
        } finally {
            console.warn = warn;
        }

        expect(warnings[0]).toContain('could not be read');
    });

    test("a change names what it changes: the rest of the agent's settings stay, even when the caller passes them as undefined", async () => {
        const chosen = program('my-opencode', 'x');
        const reg = registry();

        reg.update('opencode', { enabled: false, env: { KEY: 'v' } });
        reg.update('opencode', { enabled: undefined, env: undefined, path: chosen });

        expect(await byId(reg, 'opencode')).toMatchObject({ status: 'disabled', path: chosen });

        reg.update('opencode', { enabled: true });

        expect(await reg.resolve('opencode')).toMatchObject({
            ok: true,
            agent: { command: chosen, env: { KEY: 'v' } },
        });
    });

    test('a program is a name or an absolute path: a relative one would be read against the wrong folder', () => {
        const reg = registry();

        expect(() => reg.add({ id: 'rel', name: 'Rel', command: './agent', args: [] })).toThrow(
            /program name or an absolute path/
        );
        expect(() => reg.update('opencode', { path: 'bin/opencode' })).toThrow(/must be absolute/);

        reg.add({ id: 'abs', name: 'Abs', command: '/usr/bin/agent', args: [] });

        expect(() => reg.update('abs', { command: '../agent' })).toThrow(/program name or an absolute path/);
        expect(reg.has('rel')).toBe(false);
    });

    test('a variable set for Claude Code replaces its default, and is how an API key reaches it', async () => {
        program('claude', 'x');

        const reg = registry();

        reg.update('claude', { env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'true', ANTHROPIC_API_KEY: 'k' } });

        const resolved = await reg.resolve('claude');

        expect(resolved.ok && resolved.agent.env).toMatchObject({
            ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
            ANTHROPIC_API_KEY: 'k',
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        });
    });

    test('agents.json keeps what is usable of a damaged file, and what is written is private to the user', () => {
        const dataDir = join(root, 'data');

        mkdirSync(dataDir);
        writeFileSync(
            join(dataDir, 'agents.json'),
            JSON.stringify({
                agents: [
                    null,
                    7,
                    { id: 'good', command: ' tool ', args: ['a', 1], env: { A: '1' } },
                    { id: 'claude', command: 'x' },
                    { id: 'fake', command: 'x' },
                    { id: 'Bad Id', command: 'x' },
                    { id: 'nocommand' },
                    { id: 'twice', command: 'first' },
                    { id: 'twice', command: 'second' },
                    { id: 'badenv', command: 'x', env: { A: 1 } },
                ],
                overrides: {
                    cursor: { enabled: 'no', path: 5, env: { A: 1 } },
                    opencode: { enabled: false, path: '/x/opencode', env: { K: 'v' } },
                    gemini: 7,
                },
            })
        );

        const reg = registry(dataDir);

        reg.update('good', { name: 'Good one' });

        const saved = JSON.parse(readFileSync(join(dataDir, 'agents.json'), 'utf8'));

        expect(saved.agents).toEqual([
            { id: 'good', name: 'Good one', command: 'tool', args: ['a', '1'], env: { A: '1' } },
            { id: 'twice', name: 'twice', command: 'first', args: [] },
            { id: 'badenv', name: 'badenv', command: 'x', args: [] },
        ]);
        expect(saved.overrides).toEqual({
            cursor: {},
            good: {},
            opencode: { enabled: false, path: '/x/opencode', env: { K: expect.stringMatching(/^enc:v1:/) } },
        });
        expect(statSync(join(dataDir, 'agents.json')).mode & 0o777).toBe(0o600);
        expect(statSync(join(dataDir, 'agents.key')).mode & 0o777).toBe(0o600);
    });

    test("the values of an agent's environment are sealed in the file, open in memory, and survive a restart", async () => {
        program('claude', '2.1.325 (Claude Code)');

        const dataDir = join(root, 'data');
        const reg = registry(dataDir);

        reg.update('claude', { env: { ANTHROPIC_AUTH_TOKEN: 'sk-secret-123', ANTHROPIC_BASE_URL: 'https://x.test' } });

        const file = readFileSync(join(dataDir, 'agents.json'), 'utf8');

        expect(file).not.toContain('sk-secret-123');
        expect(file).not.toContain('https://x.test');
        expect(JSON.parse(file).overrides.claude.env.ANTHROPIC_AUTH_TOKEN).toMatch(/^enc:v1:/);
        expect(readFileSync(join(dataDir, 'agents.key')).length).toBe(32);

        // A second save of the same value is another text (a new nonce), and both open.
        reg.update('claude', { env: { ANTHROPIC_AUTH_TOKEN: 'sk-secret-123', ANTHROPIC_BASE_URL: 'https://x.test' } });
        expect(readFileSync(join(dataDir, 'agents.json'), 'utf8')).not.toBe(file);

        const again = registry(dataDir);

        expect((await byId(again, 'claude'))?.overrides?.env).toEqual({
            ANTHROPIC_AUTH_TOKEN: 'sk-secret-123',
            ANTHROPIC_BASE_URL: 'https://x.test',
        });
        expect((await again.probeTarget('claude', {}))?.env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: 'sk-secret-123' });
    });

    test('a sealed value that cannot be opened is left out with a warning that does not name the value, and the rest still opens', async () => {
        const dataDir = join(root, 'data');
        const first = registry(dataDir);

        first.update('claude', { env: { A_KEY: 'one', B_KEY: 'two' } });

        const saved = JSON.parse(readFileSync(join(dataDir, 'agents.json'), 'utf8'));

        saved.overrides.claude.env.A_KEY = `${saved.overrides.claude.env.A_KEY.slice(0, -4)}AAAA`;
        writeFileSync(join(dataDir, 'agents.json'), JSON.stringify(saved));

        const warnings: string[] = [];
        const warn = console.warn;

        console.warn = (message: string) => warnings.push(message);

        try {
            const reg = registry(dataDir);

            expect((await byId(reg, 'claude'))?.overrides?.env).toEqual({ B_KEY: 'two' });
        } finally {
            console.warn = warn;
        }

        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('A_KEY of claude');
        expect(warnings[0]).not.toContain('one');

        // The key file gone: nothing sealed can be opened, and the daemon still starts.
        rmSync(join(dataDir, 'agents.key'));
        console.warn = () => {};

        try {
            expect((await byId(registry(dataDir), 'claude'))?.overrides?.env).toBeUndefined();
        } finally {
            console.warn = warn;
        }
    });

    test('a change that cannot be written is not kept either', async () => {
        const dataDir = join(root, 'data');

        // A folder where the file belongs: the write fails.
        mkdirSync(join(dataDir, 'agents.json'), { recursive: true });

        const warn = console.warn;

        console.warn = () => undefined;

        const reg = registry(dataDir);

        console.warn = warn;

        expect(() => reg.add({ id: 'lost', name: 'Lost', command: 'x', args: [] })).toThrow();
        expect(() => reg.update('opencode', { enabled: false })).toThrow();
        expect(reg.has('lost')).toBe(false);
        expect(await byId(reg, 'opencode')).toMatchObject({ enabled: true });
    });

    test('results are reused for a short while', async () => {
        let now = 0;
        const reg = new AgentRegistry({ discovery: discovery(), now: () => now });
        const first = await reg.list();

        now = 10_000;
        expect(await reg.list()).toBe(first);
        now = 31_000;
        expect(await reg.list()).not.toBe(first);
    });
});
