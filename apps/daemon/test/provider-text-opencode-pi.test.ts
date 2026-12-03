import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROVIDERS } from '../src/providers/builtin';
import { GenerateFailure, TextGeneration } from '../src/providers/generate';
import { PullRequestDescriptionError } from '../src/providers/prDescription';

import type { Provider } from '../src/providers/types';

const posix = process.platform !== 'win32';
/** The stand-in programs are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withStandIn = posix ? describe : describe.skip;

let root: string;
/** Each stand-in program is in a folder of its own, so a test may have two. */
let made = 0;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-text-recipes-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const provider = (id: string): Provider => PROVIDERS.find(candidate => candidate.spec.id === id)!;

/** What a stand-in program recorded: one file for each thing it saw. */
const seen = (dir: string, item: string) => readFileSync(join(dir, item), 'utf8');
const lines = (text: string) => text.split('\n').filter(Boolean);

/** A stand-in `opencode`: answers `--version` with `version`, and for a run records how it was called and prints `answer`. */
function standInOpenCode(version = 'opencode v2.4.4') {
    const dir = join(root, `stand-in-opencode-${++made}`);
    const program = join(dir, 'opencode');

    mkdirSync(dir);
    writeFileSync(join(dir, 'version'), version);
    writeFileSync(join(dir, 'auth'), 'No authenticated integrations');
    writeFileSync(join(dir, 'answer'), 'Fix Settings Login Redirect\n');
    writeFileSync(
        program,
        [
            '#!/bin/sh',
            'PATH=/usr/bin:/bin',
            `dir='${dir}'`,
            'if [ "$1" = "--version" ]; then cat "$dir/version"; exit 0; fi',
            'if [ "$1" = "auth" ]; then echo "$@" > "$dir/auth-argv"; cat "$dir/auth"; exit 0; fi',
            'echo run >> "$dir/count"',
            ': > "$dir/argv"',
            'for arg in "$@"; do printf \'%s\\n\' "$arg" >> "$dir/argv"; done',
            'cat > "$dir/stdin"',
            'pwd -P > "$dir/cwd"',
            'ls -A | wc -l | tr -d " " > "$dir/cwd-entries"',
            'ls -A "$XDG_CONFIG_HOME" | wc -l | tr -d " " > "$dir/config-entries"',
            'printf "%s" "$OPENCODE_CONFIG_CONTENT" > "$dir/content"',
            'printf "%s" "$OPENCODE_DB" > "$dir/db"',
            'printf "%s" "$XDG_CONFIG_HOME" > "$dir/xdg"',
            'env | cut -d= -f1 > "$dir/env-names"',
            'cat "$dir/answer"',
        ].join('\n')
    );
    chmodSync(program, 0o755);

    return { dir, program, read: (item: string) => seen(dir, item) };
}

/** A stand-in `pi`: prints the key it was given for `auth print-api-key` (or fails as Pi does), lists models, and for a run records how it was called and prints `answer`. */
function standInPi({ key, list = '' }: { key?: string; list?: string } = {}) {
    const dir = join(root, `stand-in-pi-${++made}`);
    const program = join(dir, 'pi');

    mkdirSync(dir);
    writeFileSync(join(dir, 'answer'), 'Fix Settings Login Redirect\n');
    writeFileSync(join(dir, 'list'), list);
    if (key !== undefined) writeFileSync(join(dir, 'key'), key);
    writeFileSync(
        program,
        [
            '#!/bin/sh',
            'PATH=/usr/bin:/bin',
            `dir='${dir}'`,
            'if [ "$1" = "auth" ]; then',
            '  echo "$@" >> "$dir/auth-calls"',
            '  if [ -f "$dir/key" ]; then cat "$dir/key"; exit 0; fi',
            '  echo "Error: No usable API key is configured" >&2; exit 1',
            'fi',
            'if [ "$1" = "--list-models" ]; then cat "$dir/list"; exit 0; fi',
            'echo run >> "$dir/count"',
            ': > "$dir/argv"',
            'agent=""; previous=""',
            'for arg in "$@"; do printf \'%s\\n\' "$arg" >> "$dir/argv"; [ "$previous" = "--agent-dir" ] && agent="$arg"; previous="$arg"; done',
            'cat > "$dir/stdin"',
            'pwd -P > "$dir/cwd"',
            'ls -A | wc -l | tr -d " " > "$dir/cwd-entries"',
            'ls -A "$agent" > "$dir/agent-entries"',
            'if [ -f "$agent/models.json" ]; then cat "$agent/models.json" > "$dir/models"; fi',
            'printf "%s" "$agent" > "$dir/agent"',
            'env | cut -d= -f1 > "$dir/env-names"',
            'cat "$dir/answer"',
        ].join('\n')
    );
    chmodSync(program, 0o755);

    return { dir, program, read: (item: string) => seen(dir, item) };
}

const generation = (program: string, env: Record<string, string>) =>
    new TextGeneration({ target: async () => ({ program, env }), dataDir: join(root, 'data') });

/** The pull request writer of a provider that has one from a comparison, run on a prompt. */
const describePullRequest = (id: string, prompt: string, target: { program: string; env: Record<string, string> }) => {
    const writer = provider(id).pullRequest;

    if (writer?.kind !== 'comparison') throw new Error(`${id} has no comparison writer`);

    return writer.run(prompt, target, new AbortController().signal, 30_000);
};

const failure = async (run: Promise<unknown>): Promise<GenerateFailure> => {
    const error = await run.then(
        () => undefined,
        reason => reason as unknown
    );

    expect(error).toBeInstanceOf(GenerateFailure);

    return error as GenerateFailure;
};

withStandIn('OpenCode writes text', () => {
    /** The person's home: a global configuration with a model, two providers, comments, and what a run must not take (an instruction file, plugins, an MCP server). */
    function home() {
        const dir = join(root, 'home');
        const config = join(dir, '.config', 'opencode');

        mkdirSync(config, { recursive: true });
        writeFileSync(
            join(config, 'opencode.jsonc'),
            `{
    // the model I use
    "model": "local/qwen",
    "provider": {
        "local": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "http://127.0.0.1:1234/v1" }, "models": { "qwen": {} } },
        "other": { "options": { "apiKey": "OTHER-SECRET" } },
    },
    "plugin": ["some-plugin"],
    "mcp": { "files": { "type": "local", "command": ["x"] } },
    "instructions": ["/mine/AGENTS.md"],
}`
        );
        writeFileSync(join(config, 'AGENTS.md'), 'GLOBAL-RULES');

        return { dir, env: { PATH: process.env.PATH ?? '', HOME: dir } };
    }

    test('runs `opencode run` with no tools, a folder of its own, the model and provider the person set up, and nothing else of their configuration', async () => {
        const opencode = standInOpenCode();
        const person = home();
        const answer = await generation(opencode.program, {
            ...person.env,
            // What would change the run: another file of configuration, another directory, a rule.
            OPENCODE_CONFIG: '/mine/other.json',
            OPENCODE_CONFIG_DIR: '/mine/dir',
            OPENCODE_PERMISSION: '{}',
        }).run('opencode', 'Files changed: a.ts', { kind: 'commitMessage' });

        expect(answer).toBe('Fix Settings Login Redirect\n');
        expect(lines(opencode.read('argv'))).toEqual([
            'run',
            '--standalone',
            '--archived',
            '--title',
            't',
            '--agent',
            'text',
            '-m',
            'local/qwen',
        ]);
        expect(opencode.read('stdin')).toBe('Files changed: a.ts');

        const content = JSON.parse(opencode.read('content'));

        expect(content).toEqual({
            default_agent: 'text',
            agents: {
                text: {
                    mode: 'primary',
                    description: 'text only',
                    system: 'You write git commit messages. Reply with the single line asked for, nothing else.',
                    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
                },
                title: { disabled: true },
            },
            instructions: [],
            snapshots: false,
            share: 'disabled',
            automations: false,
            websearch: false,
            warming: false,
            model: 'local/qwen',
            // The provider of the model, as the person defined it: not the other one, and not their plugins, servers or instruction files.
            provider: {
                local: {
                    npm: '@ai-sdk/openai-compatible',
                    options: { baseURL: 'http://127.0.0.1:1234/v1' },
                    models: { qwen: {} },
                },
            },
        });
        expect(opencode.read('content')).not.toContain('OTHER-SECRET');

        // The configuration folder is empty, so `AGENTS.md` of theirs is not read; the working folder is empty and is not theirs; the database is not theirs; and the person's own variables are gone.
        expect(opencode.read('config-entries').trim()).toBe('0');
        expect(opencode.read('cwd-entries').trim()).toBe('0');
        expect(opencode.read('xdg')).not.toContain('home');
        expect(opencode.read('db')).toStartWith(opencode.read('xdg').replace(/\/config$/, ''));
        expect(opencode.read('env-names')).not.toMatch(/^OPENCODE_(?:CONFIG|CONFIG_DIR|PERMISSION)$/m);
        expect(lines(opencode.read('env-names'))).toEqual(
            expect.arrayContaining([
                'OPENCODE_DISABLE_PROJECT_CONFIG',
                'OPENCODE_DISABLE_CLAUDE_CODE',
                'OPENCODE_DISABLE_AUTOUPDATE',
                'OPENCODE_DISABLE_MODELS_FETCH',
            ])
        );
        // Nothing of the run is left.
        expect(existsSync(opencode.read('cwd').trim())).toBe(false);
        expect(existsSync(opencode.read('xdg'))).toBe(false);
    });

    test('writes a chat title with the instructions of a title, and a pull request description with its own', async () => {
        const opencode = standInOpenCode();
        const env = home().env;

        await generation(opencode.program, env).run('opencode', '<message>\nhi\n</message>', { kind: 'chatTitle' });

        expect(JSON.parse(opencode.read('content')).agents.text.system).toStartWith('You write titles for chats.');

        writeFileSync(join(opencode.dir, 'answer'), '```json\n{"title":"T","body":"B"}\n```\n');

        const written = await describePullRequest('opencode', 'Diff of a branch', { program: opencode.program, env });

        expect(JSON.parse(written)).toEqual({ title: 'T', body: 'B' });
        expect(JSON.parse(opencode.read('content')).agents.text.system).toStartWith('Write pull request descriptions.');
    });

    test('takes the model a person saved for the agent in Advanced over their configuration, and starts without `-m` when none names one', async () => {
        const opencode = standInOpenCode();
        const env = home().env;

        await generation(opencode.program, {
            ...env,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
                model: 'saved/m1',
                provider: { saved: { options: { apiKey: 'k' } } },
            }),
        }).run('opencode', 'x');

        expect(lines(opencode.read('argv')).slice(-2)).toEqual(['-m', 'saved/m1']);
        expect(JSON.parse(opencode.read('content')).provider).toEqual({ saved: { options: { apiKey: 'k' } } });

        await generation(opencode.program, { PATH: env.PATH, HOME: join(root, 'nobody') }).run('opencode', 'x');

        expect(lines(opencode.read('argv'))).not.toContain('-m');
        expect(JSON.parse(opencode.read('content'))).not.toHaveProperty('provider');
    });

    test('says that OpenCode 1 cannot write text, and does not start a run', async () => {
        const opencode = standInOpenCode('opencode v1.19.6');
        const refused = await failure(generation(opencode.program, home().env).run('opencode', 'x'));

        expect(refused.reason).toBe('failed');
        expect(refused.hint).toBe(
            'This OpenCode is version 1, and only version 2 can write text. Update OpenCode, then try again'
        );
        expect(existsSync(join(opencode.dir, 'count'))).toBe(false);
    });

    test('fails without a hint when the program does not say its version, and when it answers nothing', async () => {
        const silent = standInOpenCode('not a version');

        expect((await failure(generation(silent.program, home().env).run('opencode', 'x'))).hint).toBeUndefined();

        const mute = standInOpenCode();

        writeFileSync(join(mute.dir, 'answer'), '');

        expect((await failure(generation(mute.program, home().env).run('opencode', 'x'))).reason).toBe('failed');
    });

    test('is a provider the commit message, pull request and chat title choosers list, after the three that wrote text before', () => {
        const opencode = provider('opencode');

        expect(opencode.gitTextPriority).toBe(3);
        expect([opencode.commitMessage, opencode.chatTitle].map(capability => capability?.kind)).toEqual([
            'process',
            'process',
        ]);
        expect(opencode.pullRequest?.kind).toBe('comparison');
        expect(opencode.spec.settings?.map(setting => setting.id)).toEqual(['commitMessage']);
        // It does not say that a local model stays on the machine: where the text goes is the model the person set up.
        expect(opencode.spec.settings?.[0]?.description).toBe(
            'Send the changed files to the model OpenCode is set up with to write commit messages'
        );
    });
});

withStandIn('Pi writes text', () => {
    /** The person's agent folder: settings that name a model, two providers they defined, and a login that must go nowhere. */
    function agentDir(settings: object | null = { defaultProvider: 'local', defaultModel: 'qwen' }) {
        const dir = join(root, 'person', '.pi', 'agent');

        mkdirSync(dir, { recursive: true });
        if (settings) writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
        writeFileSync(
            join(dir, 'models.json'),
            JSON.stringify({
                providers: {
                    local: {
                        baseUrl: 'http://localhost:11434/v1',
                        api: 'openai-completions',
                        apiKey: 'ollama',
                        models: [{ id: 'qwen' }],
                    },
                    gateway: { baseUrl: 'https://gw.example/v1', apiKey: 'GATEWAY-SECRET' },
                },
            })
        );
        writeFileSync(join(dir, 'auth.json'), '{"anthropic":{"type":"api_key","key":"AUTH-JSON-SECRET"}}', {
            mode: 0o600,
        });
        writeFileSync(join(dir, 'APPEND_SYSTEM.md'), 'APPENDED-RULES');

        return { dir, env: { PATH: process.env.PATH ?? '', HOME: join(root, 'person'), PI_CODING_AGENT_DIR: dir } };
    }

    test('runs `pi --print` with no tools, no session and no files of the person, on the model they start Pi with and the key `pi auth print-api-key` gives', async () => {
        const pi = standInPi({ key: 'sk-resolved\n' });
        const person = agentDir();
        const answer = await generation(pi.program, person.env).run('pi', 'Files changed: a.ts', {
            kind: 'commitMessage',
        });

        expect(answer).toBe('Fix Settings Login Redirect\n');
        expect(lines(pi.read('auth-calls'))).toEqual(['auth print-api-key --provider local --model qwen']);
        expect(lines(pi.read('argv'))).toEqual([
            '--print',
            '--no-session',
            '--no-tools',
            '--no-extensions',
            '--no-skills',
            '--no-prompt-templates',
            '--no-context-files',
            '--no-mcp',
            '--no-approve',
            '--offline',
            '--thinking',
            'off',
            '--system-prompt',
            'You write git commit messages. Reply with the single line asked for, nothing else.',
            '--agent-dir',
            pi.read('agent'),
            '--provider',
            'local',
            '--model',
            'qwen',
            '--api-key',
            'sk-resolved',
        ]);
        expect(pi.read('stdin')).toBe('Files changed: a.ts');

        // The folder the run was given holds one file, the provider of the model as the person defined it: not their other provider, their login or their appended rules.
        expect(pi.read('agent')).not.toBe(person.dir);
        expect(lines(pi.read('agent-entries'))).toEqual(['models.json']);
        expect(JSON.parse(pi.read('models'))).toEqual({
            providers: {
                local: {
                    baseUrl: 'http://localhost:11434/v1',
                    api: 'openai-completions',
                    apiKey: 'ollama',
                    models: [{ id: 'qwen' }],
                },
            },
        });
        expect(pi.read('models')).not.toContain('GATEWAY-SECRET');
        expect(pi.read('argv')).not.toContain('AUTH-JSON-SECRET');
        expect(pi.read('cwd-entries').trim()).toBe('0');
        expect(existsSync(pi.read('agent'))).toBe(false);
        // The person's folder is as it was.
        expect(readFileSync(join(person.dir, 'auth.json'), 'utf8')).toContain('AUTH-JSON-SECRET');
    });

    test('writes a chat title and a pull request description with their own instructions', async () => {
        const pi = standInPi({ key: 'sk-resolved' });
        const person = agentDir();

        await generation(pi.program, person.env).run('pi', '<message>\nhi\n</message>', { kind: 'chatTitle' });

        expect(lines(pi.read('argv'))[lines(pi.read('argv')).indexOf('--system-prompt') + 1]).toStartWith(
            'You write titles for chats.'
        );

        writeFileSync(join(pi.dir, 'answer'), '```\n{"title":"T","body":"B"}\n```');

        const written = await describePullRequest('pi', 'Diff of a branch', { program: pi.program, env: person.env });

        expect(JSON.parse(written)).toEqual({ title: 'T', body: 'B' });
    });

    test('uses the first model Pi lists as ready when its settings name none, and refuses with a sentence when Pi lists none', async () => {
        const pi = standInPi({
            key: 'k',
            list: 'provider  model        context  max-out  thinking  images\nanthropic  claude-x/y   200K     64K      yes       yes\n',
        });
        const person = agentDir(null);

        await generation(pi.program, person.env).run('pi', 'x');

        expect(lines(pi.read('argv')).slice(-6)).toEqual([
            '--provider',
            'anthropic',
            '--model',
            'claude-x/y',
            '--api-key',
            'k',
        ]);
        // The provider is not one the person defined, so the folder holds no `models.json`.
        expect(pi.read('agent-entries')).toBe('');

        const none = standInPi({ key: 'k' });
        const refused = await failure(generation(none.program, person.env).run('pi', 'x'));

        expect(refused.hint).toBe('Pi has no model to write with: connect a provider in Pi with /login');
        expect(existsSync(join(none.dir, 'count'))).toBe(false);
    });

    test('says plainly that it found no key, never prints one, and does not start the run', async () => {
        const pi = standInPi();
        const refused = await failure(generation(pi.program, agentDir().env).run('pi', 'x'));

        expect(refused.reason).toBe('failed');
        expect(refused.hint).toBe(
            'Pi has no API key for local: sign in with /login in Pi, or set the key in the environment'
        );
        expect(refused.stack).not.toContain('No usable API key');
        expect(existsSync(join(pi.dir, 'count'))).toBe(false);

        const description = describePullRequest('pi', 'Diff', { program: pi.program, env: agentDir().env });

        await expect(description).rejects.toMatchObject({ name: 'PullRequestDescriptionError', hint: refused.hint });
        await expect(description).rejects.toBeInstanceOf(PullRequestDescriptionError);
    });

    test('is a provider the choosers list after OpenCode, and names the model it uses where it says what is sent', () => {
        const pi = provider('pi');

        expect(pi.gitTextPriority).toBe(4);
        expect([pi.commitMessage, pi.chatTitle].map(capability => capability?.kind)).toEqual(['process', 'process']);
        expect(pi.pullRequest?.kind).toBe('comparison');
        expect(pi.spec.settings?.[0]?.description).toBe(
            'Send the changed files to the model Pi is set up with to write commit messages'
        );
    });
});

describe('a pull request comparison that is too large for the writer', () => {
    test('is not sent, whatever the agent', async () => {
        const run = describePullRequest('pi', 'x'.repeat(450 * 1024 + 1), { program: '/nowhere/pi', env: {} });

        await expect(run).rejects.toMatchObject({ reason: 'too_large' });
    });
});

withStandIn('what Pi and OpenCode say of being signed in, which the choosers need', () => {
    const context = (program: string, env: Record<string, string>) => ({
        program,
        env,
        cwd: root,
        fetch,
        now: Date.now,
        platform: process.platform,
        home: root,
    });
    const signIn = async (id: string, program: string, env: Record<string, string>) =>
        (await provider(id).read!(context(program, env))).signIn;

    test('Pi is signed in when it lists a model, and not known to be otherwise: never signed out', async () => {
        const listed = standInPi({
            list: 'provider  model  context  max-out  thinking  images\nlocal     qwen   32K      8K       no        no\n',
        });
        const env = { PATH: process.env.PATH ?? '', HOME: root };

        expect(await signIn('pi', listed.program, env)).toMatchObject({ status: 'signed-in' });
        expect(await signIn('pi', standInPi().program, env)).toMatchObject({ status: 'unknown' });
    });

    test('OpenCode is signed in when a provider is connected or its configuration names a model, and not known to be otherwise: never signed out', async () => {
        const opencode = standInOpenCode();
        const bare = { PATH: process.env.PATH ?? '', HOME: join(root, 'nobody') };

        expect(await signIn('opencode', opencode.program, bare)).toMatchObject({ status: 'unknown' });
        // 2.x runs the command against a private server, not the background service.
        expect(opencode.read('auth-argv').trim()).toBe('auth list --standalone');

        writeFileSync(join(opencode.dir, 'auth'), 'Anthropic  api key');

        expect(await signIn('opencode', opencode.program, bare)).toMatchObject({ status: 'signed-in' });

        const person = join(root, 'person');

        mkdirSync(join(person, '.config', 'opencode'), { recursive: true });
        writeFileSync(join(person, '.config', 'opencode', 'opencode.json'), '{"model":"local/qwen"}');
        writeFileSync(join(opencode.dir, 'auth'), 'No authenticated integrations');

        expect(await signIn('opencode', opencode.program, { ...bare, HOME: person })).toMatchObject({
            status: 'signed-in',
        });
    });
});
