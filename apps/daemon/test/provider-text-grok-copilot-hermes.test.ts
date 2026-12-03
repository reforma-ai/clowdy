import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROVIDERS } from '../src/providers/builtin';
import { GenerateFailure, TextGeneration } from '../src/providers/generate';
import { GROK_TOOLS } from '../src/providers/grok/text';
import { PullRequestDescriptionError } from '../src/providers/prDescription';

import type { Provider } from '../src/providers/types';

const posix = process.platform !== 'win32';
/** The stand-in programs are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withStandIn = posix ? describe : describe.skip;

let root: string;
/** Each stand-in program is in a folder of its own, so a test may have two. */
let made = 0;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-text-recipes-2-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const provider = (id: string): Provider => PROVIDERS.find(candidate => candidate.spec.id === id)!;

/** What a stand-in program recorded: one file for each thing it saw. */
const seen = (dir: string, item: string) => readFileSync(join(dir, item), 'utf8');
const lines = (text: string) => text.split('\n').filter(Boolean);

const generation = (program: string, env: Record<string, string>, options: { timeoutMs?: number } = {}) =>
    new TextGeneration({ target: async () => ({ program, env }), dataDir: join(root, 'data'), ...options });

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

/** The place a stand-in runs from: the scripts of one program, as a folder and a path. */
function standIn(name: string, script: (dir: string) => string[]) {
    const dir = join(root, `stand-in-${name}-${++made}`);
    const program = join(dir, name);

    mkdirSync(dir);
    writeFileSync(program, ['#!/bin/sh', 'PATH=/usr/bin:/bin', `dir='${dir}'`, ...script(dir)].join('\n'));
    chmodSync(program, 0o755);

    return { dir, program, read: (item: string) => seen(dir, item) };
}

const GROK_ANSWER = JSON.stringify({
    text: 'Fix Settings Login Redirect',
    stopReason: 'end_turn',
    sessionId: '01a23a33-2f43-7011-96fb-044c3c4322a3',
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Fix Settings Login Redirect',
    session_id: '01a23a33-2f43-7011-96fb-044c3c4322a3',
});

/**
 * A stand-in `grok`: for a run it records how it was called, what its folders and environment were and what it was given, writes a session into its `GROK_HOME` as the real one does
 * (`sessions/<folder>/<id>/tool_definitions.json`, which holds the tools it sent), and prints `answer`; for `sessions delete` it records the id and removes that session.
 */
function standInGrok(answer = GROK_ANSWER, { code = 0, tools = '[]' }: { code?: number; tools?: string } = {}) {
    const stand = standIn('grok', () => [
        'if [ "$1" = "sessions" ]; then',
        '  echo "$@" >> "$dir/sessions-calls"',
        '  printenv GROK_HOME > "$dir/sessions-grok-home"',
        '  rm -rf "$GROK_HOME/sessions/$(ls "$GROK_HOME/sessions" | head -1)/$3"',
        '  [ -f "$dir/delete-fails" ] && { echo "cannot delete" >&2; exit 1; }',
        '  exit 0',
        'fi',
        'echo run >> "$dir/count"',
        ': > "$dir/argv"',
        'for arg in "$@"; do printf \'%s\\n\' "$arg" >> "$dir/argv"; done',
        'cat > "$dir/stdin"',
        'pwd -P > "$dir/cwd"',
        'ls -A | wc -l | tr -d " " > "$dir/cwd-entries"',
        'ls -A "$GROK_HOME" | wc -l | tr -d " " > "$dir/home-entries-at-start"',
        'printenv HOME > "$dir/home"',
        'printenv GROK_HOME > "$dir/grok-home"',
        'printenv GROK_AUTH_PATH > "$dir/auth-path"',
        'printenv GROK_DISABLE_AUTOUPDATER > "$dir/autoupdater"',
        'env | cut -d= -f1 > "$dir/env-names"',
        'mkdir -p "$GROK_HOME/sessions/%2Fwork/01a23a33-2f43-7011-96fb-044c3c4322a3"',
        'cat "$dir/tools" > "$GROK_HOME/sessions/%2Fwork/01a23a33-2f43-7011-96fb-044c3c4322a3/tool_definitions.json"',
        'cat "$dir/answer"',
        `exit ${code}`,
    ]);

    writeFileSync(join(stand.dir, 'answer'), answer);
    writeFileSync(join(stand.dir, 'tools'), tools);

    return stand;
}

const LOGIN = JSON.stringify({
    'https://auth.x.ai::client': {
        key: 'GROK-TOKEN-SECRET',
        auth_mode: 'oidc',
        refresh_token: 'GROK-REFRESH-SECRET',
        email: 'person@example.com',
        oidc_issuer: 'https://auth.x.ai',
    },
});

/** The person's home: their Grok login, their Claude instruction file and everything of Grok's that a run must not read or write. */
function grokPerson(login: string | null = LOGIN, name = 'person') {
    const home = join(root, name);
    const grok = join(home, '.grok');

    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(grok, { recursive: true });
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'PERSONS-CLAUDE-RULES');
    if (login !== null) writeFileSync(join(grok, 'auth.json'), login, { mode: 0o600 });

    return { home, grok, env: { PATH: process.env.PATH ?? '', HOME: home } as Record<string, string> };
}

withStandIn('Grok writes text', () => {
    test('runs `grok -p` with no tool, no memory, our instruction as the system prompt, in a home of its own, with the person login passed by its path', async () => {
        const grok = standInGrok();
        const person = grokPerson();
        const answer = await generation(grok.program, {
            ...person.env,
            // A file of configuration of theirs that the environment names would change what a run does.
            GROK_CONFIG: join(person.home, 'config.toml'),
            GROK_CONFIG_PATH: join(person.home, 'config.toml'),
        }).run('grok', 'Files changed: a.ts', { kind: 'commitMessage' });

        expect(answer).toBe('Fix Settings Login Redirect');
        expect(lines(grok.read('argv'))).toEqual([
            '-p',
            '--output-format',
            'json',
            '--system-prompt',
            'You write git commit messages. Reply with the single line asked for, nothing else.',
            '--no-memory',
            '--no-subagents',
            '--disable-web-search',
            '--disallowed-tools',
            GROK_TOOLS.join(','),
            '--reasoning-effort',
            'low',
            '--max-turns',
            '1',
        ]);
        expect(GROK_TOOLS).toHaveLength(24);
        expect(grok.read('stdin')).toBe('Files changed: a.ts');

        // Two folders of its own in place of the person's home and `~/.grok`; the login by its path, never as a copy; no file of theirs in reach.
        expect(grok.read('home').trim()).not.toBe(person.home);
        expect(grok.read('grok-home').trim()).not.toBe(person.grok);
        expect(grok.read('grok-home').trim()).not.toStartWith(person.home);
        expect(grok.read('auth-path').trim()).toBe(join(person.grok, 'auth.json'));
        expect(grok.read('home-entries-at-start').trim()).toBe('0');
        expect(grok.read('cwd-entries').trim()).toBe('0');
        expect(grok.read('autoupdater').trim()).toBe('1');
        expect(lines(grok.read('env-names'))).not.toContain('GROK_CONFIG');
        expect(lines(grok.read('env-names'))).not.toContain('GROK_CONFIG_PATH');
        expect(grok.read('argv')).not.toContain('GROK-TOKEN-SECRET');
        expect(readFileSync(join(person.grok, 'auth.json'), 'utf8')).toBe(LOGIN);
        expect(lines(readFileSync(join(person.grok, 'auth.json'), 'utf8')).length).toBe(1);

        // The session is deleted with Grok's own command, in the run's own home, and everything of the run is gone.
        expect(lines(grok.read('sessions-calls'))).toEqual(['sessions delete 01a23a33-2f43-7011-96fb-044c3c4322a3']);
        expect(grok.read('sessions-grok-home').trim()).toBe(grok.read('grok-home').trim());
        expect(existsSync(grok.read('grok-home').trim())).toBe(false);
        expect(existsSync(grok.read('home').trim())).toBe(false);
        expect(existsSync(grok.read('cwd').trim())).toBe(false);
        // Nothing was written to the person's folders.
        expect(existsSync(join(person.grok, 'sessions'))).toBe(false);
        expect(readFileSync(join(person.home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('PERSONS-CLAUDE-RULES');
    });

    test('takes the login from `GROK_AUTH_PATH` when the person set it, and from a key in the environment when there is no login file', async () => {
        const grok = standInGrok();
        const person = grokPerson(null);
        const elsewhere = join(root, 'elsewhere-auth.json');

        writeFileSync(elsewhere, LOGIN);
        await generation(grok.program, { ...person.env, GROK_AUTH_PATH: elsewhere }).run('grok', 'x');

        expect(grok.read('auth-path').trim()).toBe(elsewhere);

        await generation(grok.program, { ...person.env, XAI_API_KEY: 'xai-key' }).run('grok', 'x');

        expect(lines(grok.read('count'))).toHaveLength(2);
    });

    test('writes a chat title and a pull request description with their own instructions', async () => {
        const grok = standInGrok();
        const person = grokPerson();

        await generation(grok.program, person.env).run('grok', '<message>\nhi\n</message>', { kind: 'chatTitle' });

        const argv = lines(grok.read('argv'));

        expect(argv[argv.indexOf('--system-prompt') + 1]).toStartWith('You write titles for chats.');

        writeFileSync(
            join(grok.dir, 'answer'),
            JSON.stringify({
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: '```json\n{"title":"T","body":"B"}\n```',
                session_id: 'abcdefgh-1',
            })
        );

        const written = await describePullRequest('grok', 'Diff of a branch', {
            program: grok.program,
            env: person.env,
        });

        expect(JSON.parse(written)).toEqual({ title: 'T', body: 'B' });

        const prArgv = lines(grok.read('argv'));

        expect(prArgv[prArgv.indexOf('--system-prompt') + 1]).toStartWith('Write pull request descriptions.');
    });

    test('is a failure when the run did not finish, though Grok exited 0 (`is_error`), and says nothing of what it printed', async () => {
        const grok = standInGrok(
            JSON.stringify({
                type: 'result',
                subtype: 'error',
                is_error: true,
                stopReason: 'cancelled',
                result: 'THE-PERSONS-TEXT-ECHOED',
                session_id: '01a23a33-2f43-7011-96fb-044c3c4322a3',
            })
        );
        const refused = await failure(generation(grok.program, grokPerson().env).run('grok', 'x'));

        expect(refused.reason).toBe('failed');
        expect(refused.hint).toBe('Grok ended without an answer: try again, or run grok in a terminal to see why');
        expect(`${refused.hint}${refused.message}`).not.toContain('THE-PERSONS-TEXT-ECHOED');
        // The session of the run that failed is deleted all the same.
        expect(lines(grok.read('sessions-calls'))).toHaveLength(1);

        const unreadable = standInGrok('this is not json');

        expect((await failure(generation(unreadable.program, grokPerson().env).run('grok', 'x'))).hint).toBe(
            'Grok ended without an answer: try again, or run grok in a terminal to see why'
        );

        const exited = standInGrok(GROK_ANSWER, { code: 1 });

        expect((await failure(generation(exited.program, grokPerson().env).run('grok', 'x'))).reason).toBe('failed');
    });

    test('says that Grok is not signed in, in the person words, when the run ends with Not signed in', async () => {
        const grok = standInGrok(
            JSON.stringify({
                type: 'error',
                message: 'Not signed in. To authenticate without a browser, run:\n  grok login --device-code',
            }),
            { code: 1 }
        );
        const refused = await failure(generation(grok.program, grokPerson().env).run('grok', 'x'));

        expect(refused.hint).toBe(
            'Grok is not signed in: sign in from Providers, or run grok login --device-auth in a terminal'
        );
    });

    test('refuses before it starts anything when there is no login to use, and when the one it has ran out', async () => {
        const grok = standInGrok();
        const none = await failure(generation(grok.program, grokPerson(null, 'nobody').env).run('grok', 'x'));

        expect(none.hint).toBe(
            'Grok is not signed in: sign in from Providers, or run grok login --device-auth in a terminal'
        );

        const expired = await failure(
            generation(
                grok.program,
                grokPerson(
                    JSON.stringify({
                        'https://auth.x.ai::client': {
                            key: 'k',
                            auth_mode: 'oidc',
                            expires_at: '2020-01-01T00:00:00Z',
                            oidc_issuer: 'https://auth.x.ai',
                        },
                    })
                ).env
            ).run('grok', 'x')
        );

        expect(expired.hint).toBe(
            "Grok's sign-in has run out: sign in again from Providers, or run grok login --device-auth"
        );
        expect(existsSync(join(grok.dir, 'count'))).toBe(false);

        const description = describePullRequest('grok', 'Diff', {
            program: grok.program,
            env: grokPerson(null, 'nobody').env,
        });

        await expect(description).rejects.toBeInstanceOf(PullRequestDescriptionError);
        await expect(description).rejects.toMatchObject({ hint: none.hint });
    });

    test('still answers when the session cannot be deleted, and says in the log when Grok sent a tool the list does not deny', async () => {
        const grok = standInGrok(GROK_ANSWER, {
            tools: JSON.stringify([{ type: 'function', function: { name: 'brand_new_tool' } }]),
        });
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

        writeFileSync(join(grok.dir, 'delete-fails'), '');

        try {
            expect(await generation(grok.program, grokPerson().env).run('grok', 'x')).toBe(
                'Fix Settings Login Redirect'
            );
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0]?.[0])).toContain('brand_new_tool');
        } finally {
            warn.mockRestore();
        }
    });

    test('is removed whole when the run does not end in time, with no session id to delete', async () => {
        const slow = standIn('grok', () => [
            'echo "$@" >> "$dir/calls"',
            'printenv GROK_HOME > "$dir/grok-home"',
            'printenv HOME > "$dir/home"',
            'mkdir -p "$GROK_HOME/sessions/x"',
            'sleep 20',
        ]);
        const refused = await failure(generation(slow.program, grokPerson().env, { timeoutMs: 1500 }).run('grok', 'x'));

        expect(refused.reason).toBe('timed_out');
        expect(existsSync(slow.read('grok-home').trim())).toBe(false);
        expect(existsSync(slow.read('home').trim())).toBe(false);
        // Nothing was asked of Grok but the run: a run that printed no id has no session to delete.
        expect(lines(slow.read('calls'))).toHaveLength(1);
    });

    test('is a provider the choosers list after Pi, with the same settings as the others', () => {
        const grok = provider('grok');

        expect(grok.gitTextPriority).toBe(5);
        expect([grok.commitMessage, grok.chatTitle].map(capability => capability?.kind)).toEqual([
            'process',
            'process',
        ]);
        expect(grok.pullRequest?.kind).toBe('comparison');
        expect(grok.ownModel).toBeUndefined();
    });
});

const copilotEvent = (type: string, data: Record<string, unknown> = {}) => JSON.stringify({ type, data });
const copilotResult = (exitCode: number) =>
    JSON.stringify({ type: 'result', sessionId: 'abc', exitCode, usage: { premiumRequests: exitCode === 0 ? 1 : 0 } });

/** What `copilot --output-format json` printed for a run that thought aloud first and then answered. */
const COPILOT_ANSWER = [
    copilotEvent('session.start'),
    copilotEvent('assistant.message', { phase: 'commentary', content: 'Let me think about the title.' }),
    copilotEvent('assistant.message', { phase: 'final_answer', content: 'Fix Settings Login Redirect' }),
    copilotEvent('assistant.idle'),
    copilotResult(0),
].join('\n');

/**
 * A stand-in `copilot`. For a run it records how it was called, its environment and the agent file it was pointed at, writes a session into its `COPILOT_HOME` as the real one does, and prints
 * `answer` (a file of the stand-in, standard error from `stderr`) with the exit code `code`. With `--acp` it answers `initialize` and `session/new` as ACP does, or refuses `session/new` with
 * `Authentication required` when the file `auth-required` exists.
 */
function standInCopilot(answer = COPILOT_ANSWER, { code = 0, stderr = '' }: { code?: number; stderr?: string } = {}) {
    const stand = standIn('copilot', () => [
        'if [ "$1" = "--acp" ]; then',
        '  echo "$@" > "$dir/acp-argv"',
        '  printenv COPILOT_HOME > "$dir/acp-home"',
        '  printenv COPILOT_CACHE_HOME > "$dir/acp-cache"',
        '  env | cut -d= -f1 > "$dir/acp-env-names"',
        '  mkdir -p "$COPILOT_HOME/session-state/s1"',
        '  while IFS= read -r line; do',
        '    id=$(printf \'%s\' "$line" | sed -n \'s/.*"id":\\([0-9]*\\).*/\\1/p\')',
        '    case "$line" in',
        '      *\'"method":"initialize"\'*) printf \'{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\\n\' "$id";;',
        '      *\'"method":"session/new"\'*)',
        '        if [ -f "$dir/auth-required" ]; then printf \'{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"Authentication required"}}\\n\' "$id"',
        '        else printf \'{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"s1","configOptions":[]}}\\n\' "$id"; fi;;',
        '    esac',
        '  done',
        '  exit 0',
        'fi',
        'echo run >> "$dir/count"',
        ': > "$dir/argv"',
        'for arg in "$@"; do printf \'%s\\n\' "$arg" >> "$dir/argv"; done',
        'cat > "$dir/stdin"',
        'pwd -P > "$dir/cwd"',
        'ls -A | wc -l | tr -d " " > "$dir/cwd-entries"',
        'printenv COPILOT_HOME > "$dir/home"',
        'printenv COPILOT_CACHE_HOME > "$dir/cache"',
        'printenv COPILOT_AUTO_UPDATE > "$dir/autoupdate"',
        'env | cut -d= -f1 > "$dir/env-names"',
        'ls -A "$COPILOT_HOME" > "$dir/home-entries"',
        'ls -A "$COPILOT_HOME/agents" > "$dir/agents"',
        'cat "$COPILOT_HOME/agents/oneshot.agent.md" > "$dir/agent-file"',
        'mkdir -p "$COPILOT_HOME/session-state/s1" && echo x > "$COPILOT_HOME/session-state/s1/events.jsonl"',
        'cat "$dir/answer"',
        '[ -f "$dir/stderr" ] && cat "$dir/stderr" >&2',
        `exit ${code}`,
    ]);

    writeFileSync(join(stand.dir, 'answer'), answer);
    if (stderr) writeFileSync(join(stand.dir, 'stderr'), stderr);

    return stand;
}

/** The person's Copilot home, with what a run must neither read nor write: an MCP server, an instruction file, a skill and their sessions. */
function copilotPerson(name = 'person') {
    const home = join(root, name);
    const copilot = join(home, '.copilot');

    mkdirSync(join(copilot, 'session-state', 'mine'), { recursive: true });
    mkdirSync(join(copilot, 'skills', 'mine'), { recursive: true });
    writeFileSync(join(copilot, 'mcp-config.json'), '{"mcpServers":{"codegraph":{"command":"x"}}}');
    writeFileSync(join(copilot, 'copilot-instructions.md'), 'PERSONS-COPILOT-RULES');
    writeFileSync(join(copilot, 'session-state', 'mine', 'events.jsonl'), 'MY-SESSION');

    return { home, copilot, env: { PATH: process.env.PATH ?? '', HOME: home } as Record<string, string> };
}

const SAME_COPILOT_FILES = (copilot: string) =>
    ['mcp-config.json', 'copilot-instructions.md', 'session-state/mine/events.jsonl'].map(file =>
        readFileSync(join(copilot, file), 'utf8')
    );

withStandIn('Copilot writes text', () => {
    test('runs `copilot` with no tool, no instruction file of the person and no MCP server, as an agent of its own in a home of its own, and the task in the prompt as well', async () => {
        const copilot = standInCopilot();
        const person = copilotPerson();
        const before = SAME_COPILOT_FILES(person.copilot);
        const answer = await generation(copilot.program, {
            ...person.env,
            // What would send the text to another model, or change which.
            COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:1/v1',
            COPILOT_PROVIDER_API_KEY: 'BYOK-SECRET',
            COPILOT_MODEL: 'expensive-model',
            COPILOT_SKILLS_DIRS: join(person.copilot, 'skills'),
            COPILOT_HOME: person.copilot,
        }).run('copilot', 'Files changed: a.ts', { kind: 'commitMessage' });

        expect(answer).toBe('Fix Settings Login Redirect');
        // Every argument is on its own line, the empty one too (`lines` would drop it).
        expect(copilot.read('argv').split('\n').slice(0, -1)).toEqual([
            '-s',
            '--no-auto-update',
            '--available-tools',
            '',
            '--no-custom-instructions',
            '--disable-builtin-mcps',
            '--agent',
            'oneshot',
            '--output-format',
            'json',
        ]);
        expect(copilot.read('stdin')).toBe(
            'You write git commit messages. Reply with the single line asked for, nothing else.\n\nFiles changed: a.ts'
        );

        const file = copilot.read('agent-file');

        expect(file).toStartWith('---\nname: oneshot\ndescription: One shot text agent\ntools: []\n---\n');
        expect(file).toContain('You are a plain text writer, not a coding agent.');
        expect(file).toContain(
            'Instruction: You write git commit messages. Reply with the single line asked for, nothing else.'
        );
        expect(lines(copilot.read('agents'))).toEqual(['oneshot.agent.md']);

        // A home and a cache folder of the run's own, with the settings of an unattended run; none of the person's variables that change the model or the place.
        expect(copilot.read('home').trim()).not.toBe(person.copilot);
        expect(copilot.read('home').trim()).not.toStartWith(person.home);
        expect(copilot.read('cache').trim()).not.toStartWith(person.home);
        expect(copilot.read('autoupdate').trim()).toBe('false');
        expect(copilot.read('cwd-entries').trim()).toBe('0');
        expect(lines(copilot.read('env-names'))).not.toEqual(expect.arrayContaining(['COPILOT_PROVIDER_BASE_URL']));
        expect(copilot.read('env-names')).not.toMatch(/^COPILOT_(?:PROVIDER_|MODEL$|SKILLS_DIRS$)/m);

        // Everything the run made goes with it, and the person's folder is as it was.
        expect(existsSync(copilot.read('home').trim())).toBe(false);
        expect(existsSync(copilot.read('cache').trim())).toBe(false);
        expect(existsSync(copilot.read('cwd').trim())).toBe(false);
        expect(SAME_COPILOT_FILES(person.copilot)).toEqual(before);
        expect(existsSync(join(person.copilot, 'agents'))).toBe(false);
    });

    test('reads the last final answer of the JSON lines, and the last unlabelled message when none is labelled', async () => {
        const copilot = standInCopilot();

        expect(await generation(copilot.program, copilotPerson().env).run('copilot', 'x')).toBe(
            'Fix Settings Login Redirect'
        );

        writeFileSync(
            join(copilot.dir, 'answer'),
            [
                'not json at all',
                copilotEvent('assistant.message', { content: 'First' }),
                copilotEvent('assistant.message', { content: 'Second' }),
                copilotResult(0),
            ].join('\n')
        );

        expect(await generation(copilot.program, copilotPerson().env).run('copilot', 'x')).toBe('Second');
    });

    test('writes a chat title and a pull request description with their own instructions, in the agent and in the prompt', async () => {
        const copilot = standInCopilot();
        const person = copilotPerson();

        await generation(copilot.program, person.env).run('copilot', '<message>\nhi\n</message>', {
            kind: 'chatTitle',
        });

        expect(copilot.read('agent-file')).toContain('Instruction: You write titles for chats.');
        expect(copilot.read('stdin')).toStartWith('You write titles for chats.');
        expect(copilot.read('stdin')).toEndWith('<message>\nhi\n</message>');

        writeFileSync(
            join(copilot.dir, 'answer'),
            [
                copilotEvent('assistant.message', {
                    phase: 'final_answer',
                    content: '```json\n{"title":"T","body":"B"}\n```',
                }),
                copilotResult(0),
            ].join('\n')
        );

        const written = await describePullRequest('copilot', 'Diff of a branch', {
            program: copilot.program,
            env: person.env,
        });

        expect(JSON.parse(written)).toEqual({ title: 'T', body: 'B' });
        expect(copilot.read('agent-file')).toContain('Instruction: Write pull request descriptions.');
    });

    test('is a failure, with a sentence and nothing of what Copilot printed, when the result says it failed or the output is not events', async () => {
        const failed = standInCopilot(
            [
                copilotEvent('session.error', { errorType: 'query', message: 'THE-PERSONS-TEXT-ECHOED' }),
                copilotResult(1),
            ].join('\n'),
            { code: 1 }
        );
        const refused = await failure(generation(failed.program, copilotPerson().env).run('copilot', 'x'));

        expect(refused.reason).toBe('failed');
        expect(refused.hint).toBe(
            'GitHub Copilot ended without an answer: try again, or run copilot in a terminal to see why'
        );
        expect(`${refused.hint}${refused.message}`).not.toContain('THE-PERSONS-TEXT-ECHOED');

        // A result that says 1 under a process that exits 0 is a failure too, and so is a run with no answer in it.
        const lying = standInCopilot(
            [copilotEvent('assistant.message', { phase: 'final_answer', content: 'x' }), copilotResult(1)].join('\n')
        );

        expect((await failure(generation(lying.program, copilotPerson().env).run('copilot', 'x'))).hint).toBe(
            refused.hint
        );

        const empty = standInCopilot(copilotResult(0));

        expect((await failure(generation(empty.program, copilotPerson().env).run('copilot', 'x'))).reason).toBe(
            'failed'
        );
    });

    test('says that Copilot found no sign-in, in the person words, for the run that has no login', async () => {
        const unsigned = standInCopilot(copilotResult(1), {
            code: 1,
            stderr: 'Error: No authentication information found.\n\nTo authenticate, you can use any of the following methods:',
        });
        const refused = await failure(generation(unsigned.program, copilotPerson().env).run('copilot', 'x'));

        expect(refused.hint).toBe(
            'GitHub Copilot found no sign-in: use copilot login or gh auth login. A token that Copilot keeps in a plain text file under ~/.copilot is not used for this'
        );
        expect(refused.hint).not.toContain('To authenticate, you can use');
    });

    test('is a provider the choosers list after Grok, which says in its setting and its note what a run costs', () => {
        const copilot = provider('copilot');

        expect(copilot.gitTextPriority).toBe(6);
        expect([copilot.commitMessage, copilot.chatTitle].map(capability => capability?.kind)).toEqual([
            'process',
            'process',
        ]);
        expect(copilot.pullRequest?.kind).toBe('comparison');
        expect(copilot.ownModel).toBeUndefined();
        expect(copilot.textNote).toBe(
            'Each commit message, pull request description and chat title counts as one premium request'
        );
        expect(copilot.spec.settings?.map(setting => setting.id)).toEqual(['commitMessage']);
        expect(copilot.spec.settings?.[0]?.description).toBe(
            'Send the changed files to GitHub Copilot CLI to write commit messages. Each commit message, pull request description and chat title counts as one premium request'
        );
    });
});

withStandIn('what Copilot says of being signed in, which the choosers need', () => {
    const context = (program: string, env: Record<string, string>) => ({
        program,
        env,
        cwd: root,
        fetch,
        now: Date.now,
        platform: process.platform,
        home: root,
    });
    const read = (program: string, env: Record<string, string>) => provider('copilot').read!(context(program, env));

    test('is signed in when a session opens, not known (never signed out) when Copilot asks for authentication, in a home of its own that is gone afterwards', async () => {
        const copilot = standInCopilot();
        const person = copilotPerson();
        const before = SAME_COPILOT_FILES(person.copilot);

        expect(
            (await read(copilot.program, { ...person.env, COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:1/v1' })).signIn
        ).toEqual({
            status: 'signed-in',
        });
        // No premium request is made and no person's folder is used: the session is opened with no prompt in a folder that is removed.
        expect(copilot.read('acp-home').trim()).not.toStartWith(person.home);
        expect(copilot.read('acp-argv').trim()).toBe(
            '--acp --no-auto-update --no-custom-instructions --disable-builtin-mcps'
        );
        expect(copilot.read('acp-env-names')).not.toContain('COPILOT_PROVIDER_BASE_URL');
        expect(existsSync(copilot.read('acp-home').trim())).toBe(false);
        expect(existsSync(copilot.read('acp-cache').trim())).toBe(false);
        expect(SAME_COPILOT_FILES(person.copilot)).toEqual(before);
        expect(existsSync(join(copilot.dir, 'count'))).toBe(false);

        writeFileSync(join(copilot.dir, 'auth-required'), '');

        // Never signed out: that would make the person's chats read only, and this read cannot tell no login from one that chats use and a text run cannot (a provider of their own, a plain text token).
        const asked = await read(copilot.program, person.env);

        expect(asked.signIn.status).toBe('unknown');
        expect(asked.signIn.detail).toBe(
            'Copilot has no GitHub sign-in that Clowdy can use to write text: use copilot login or gh auth login'
        );
        expect(asked.usage.state).toBe('unavailable');
    });

    test('is not known when Copilot cannot be started or does not answer: never signed out', async () => {
        const read1 = await read(join(root, 'no-such-copilot'), copilotPerson().env);

        expect(read1.signIn.status).toBe('unknown');
        expect(read1.signIn.detail).toBe('Could not start Copilot');
    });
});

const hermesResult = (fields: Record<string, unknown>) =>
    JSON.stringify({ type: 'result', session_id: '__ID__', tokens: { input: 900, output: 16 }, ...fields });

/** What `hermes chat --format stream-json` printed for a run that answered (`__ID__` is the session the stand-in made). */
const HERMES_ANSWER = [
    JSON.stringify({ type: 'system', subtype: 'init', model: '', session_id: '' }),
    JSON.stringify({ type: 'text', text: 'Fix Settings' }),
    JSON.stringify({ type: 'text', text: ' Login Redirect' }),
    hermesResult({ exit_code: 0, text: 'Fix Settings Login Redirect' }),
].join('\n');

/**
 * A stand-in `hermes`. `chat` records how it was called, its environment and what it was given, adds a session to the stand-in's database (`db`: `id|workspace|source`, with the folder it ran in),
 * and prints `answer` with `__ID__` replaced by that session's id, exiting with `code`; `sleep` makes it wait first, as a run that does not end in time. `sessions list` and `sessions delete`
 * work on the database as Hermes's do (the list takes `--workspace NEEDLE`, matched against the path) and are recorded.
 */
function standInHermes(
    answer = HERMES_ANSWER,
    {
        code = 0,
        sleep = 0,
        hideLists = 0,
        leaky = false,
    }: { code?: number; sleep?: number; hideLists?: number; leaky?: boolean } = {}
) {
    const stand = standIn('hermes', () => [
        'if [ "$1" = "sessions" ] && [ "$2" = "list" ]; then',
        '  echo "$@" >> "$dir/list-calls"',
        '  needle=""; previous=""',
        '  for arg in "$@"; do [ "$previous" = "--workspace" ] && needle="$arg"; previous="$arg"; done',
        '  echo "Preview  Workspace  Last Active  Src  ID"',
        '  echo "------------------------------------"',
        `  [ "$(wc -l < "$dir/list-calls" | tr -d " ")" -le ${hideLists} ] && exit 0`,
        leaky ? '  needle=""' : ':',
        '  while IFS="|" read -r id workspace source; do',
        '    case "$workspace" in *"$needle"*) printf "%s  %s  just now  %s  %s\\n" "<message> hi" "$(basename "$workspace")" "$source" "$id";; esac',
        '  done < "$dir/db"',
        '  exit 0',
        'fi',
        'if [ "$1" = "sessions" ] && [ "$2" = "delete" ]; then',
        '  echo "$@" >> "$dir/delete-calls"',
        '  grep -v "^$4|" "$dir/db" > "$dir/db.next"; mv "$dir/db.next" "$dir/db"',
        '  echo "Deleted session \'$4\'."',
        '  exit 0',
        'fi',
        'echo run >> "$dir/count"',
        ': > "$dir/argv"',
        'for arg in "$@"; do printf \'%s\\n\' "$arg" >> "$dir/argv"; done',
        'cat > "$dir/stdin"',
        'pwd -P > "$dir/cwd"',
        'ls -A | wc -l | tr -d " " > "$dir/cwd-entries"',
        'printenv HERMES_EPHEMERAL_SYSTEM_PROMPT > "$dir/system-prompt"',
        'printenv HERMES_HOME > "$dir/hermes-home"',
        'id="local-$$-0123456789abcdef"',
        'echo "$id|$(pwd -P)|oneshot" >> "$dir/db"',
        sleep > 0 ? `sleep ${sleep}` : ':',
        'sed "s/__ID__/$id/" "$dir/answer"',
        `exit ${code}`,
    ]);

    writeFileSync(join(stand.dir, 'answer'), answer);
    // A session of the person's own, in another place, which no run of ours may touch.
    writeFileSync(join(stand.dir, 'db'), 'local-mine-0123456789|/Users/person/project|cli\n');

    return stand;
}

withStandIn('Hermes writes text', () => {
    const env = () => ({
        PATH: process.env.PATH ?? '',
        HOME: join(root, 'person'),
        HERMES_HOME: join(root, 'person', '.hermes'),
    });

    test('runs `hermes chat` with the toolset that has no tool, our instruction added to its own, and no rule files, in the person own Hermes', async () => {
        const hermes = standInHermes();
        const answer = await generation(hermes.program, env()).run('hermes', 'Files changed: a.ts', {
            kind: 'commitMessage',
        });

        expect(answer).toBe('Fix Settings Login Redirect');
        expect(lines(hermes.read('argv'))).toEqual([
            'chat',
            '--query-file',
            '-',
            '--format',
            'stream-json',
            '-t',
            'bot_room',
            '--ignore-rules',
        ]);
        expect(hermes.read('stdin')).toBe('Files changed: a.ts');
        expect(hermes.read('system-prompt').trim()).toBe(
            'You are a plain text writer, not a coding agent. You have no tools, no files and no shell. You write git commit messages. Reply with the single line asked for, nothing else.'
        );
        // Their home, where their provider and login are, not one of ours; a working folder that is empty and gone afterwards.
        expect(hermes.read('hermes-home').trim()).toBe(env().HERMES_HOME);
        expect(hermes.read('cwd-entries').trim()).toBe('0');
        expect(existsSync(hermes.read('cwd').trim())).toBe(false);
        // `--safe-mode` and `--ignore-user-config` would drop the instruction.
        expect(hermes.read('argv')).not.toMatch(/safe-mode|ignore-user-config/);
    });

    test('removes the session the run made, by the id of its result and with Hermes own command, and no other', async () => {
        const hermes = standInHermes();

        await generation(hermes.program, env()).run('hermes', 'x');

        const calls = lines(hermes.read('delete-calls'));

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatch(/^sessions delete --yes local-\d+-0123456789abcdef$/);
        // The id was in the result, so the list was not asked; the person's own session is as it was.
        expect(existsSync(join(hermes.dir, 'list-calls'))).toBe(false);
        expect(hermes.read('db')).toBe('local-mine-0123456789|/Users/person/project|cli\n');
    });

    test('writes a chat title and a pull request description with their own instructions', async () => {
        const hermes = standInHermes();

        await generation(hermes.program, env()).run('hermes', '<message>\nhi\n</message>', { kind: 'chatTitle' });

        expect(hermes.read('system-prompt')).toContain('You write titles for chats.');

        writeFileSync(
            join(hermes.dir, 'answer'),
            hermesResult({ exit_code: 0, text: '```json\n{"title":"T","body":"B"}\n```' })
        );

        const written = await describePullRequest('hermes', 'Diff of a branch', {
            program: hermes.program,
            env: env(),
        });

        expect(JSON.parse(written)).toEqual({ title: 'T', body: 'B' });
        expect(hermes.read('system-prompt')).toContain('Write pull request descriptions.');
    });

    test('is a failure with a sentence that says whose setup it ran in, and nothing of what Hermes printed, when it did not answer', async () => {
        const failed = standInHermes(
            hermesResult({ exit_code: 1, error: 'HTTP 404: model THE-PERSONS-MODEL-NAME', text: '' }),
            { code: 1 }
        );
        const refused = await failure(generation(failed.program, env()).run('hermes', 'x'));

        expect(refused.reason).toBe('failed');
        expect(refused.hint).toContain('your own Hermes setup');
        expect(refused.hint).toContain('reads your config.yaml');
        expect(refused.hint).toContain('may start its gateway, which stops by itself after ten idle minutes');
        expect(`${refused.hint}${refused.message}`).not.toContain('THE-PERSONS-MODEL-NAME');
        // The session of a run that failed is removed too.
        expect(lines(failed.read('delete-calls'))).toHaveLength(1);

        const unreadable = standInHermes('not events at all');

        expect((await failure(generation(unreadable.program, env()).run('hermes', 'x'))).hint).toBe(refused.hint);

        // A result with exit code 0 under a process that failed is no answer either.
        const exited = standInHermes(HERMES_ANSWER, { code: 2 });

        expect((await failure(generation(exited.program, env()).run('hermes', 'x'))).hint).toBe(refused.hint);
    });

    test('finds the session of a run that did not end in time by the folder it ran in, and removes that one only', async () => {
        const slow = standInHermes(HERMES_ANSWER, { sleep: 20 });
        const refused = await failure(generation(slow.program, env(), { timeoutMs: 1500 }).run('hermes', 'x'));

        expect(refused.reason).toBe('timed_out');

        const listed = lines(slow.read('list-calls'));

        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatch(/^sessions list --all --workspace clowdy-generate-\w+$/);
        expect(lines(slow.read('delete-calls'))).toHaveLength(1);
        expect(slow.read('db')).toBe('local-mine-0123456789|/Users/person/project|cli\n');
    });

    test('does not trust the filter of the list alone: a one-shot session of the person own is not deleted, even when the list returns it', async () => {
        const leaky = standInHermes(HERMES_ANSWER, { sleep: 20, leaky: true });

        writeFileSync(
            join(leaky.dir, 'db'),
            'local-mine-0123456789|/Users/person/project|cli\nlocal-mine-oneshot-0123|/Users/person/project|oneshot\n'
        );

        const refused = await failure(generation(leaky.program, env(), { timeoutMs: 1500 }).run('hermes', 'x'));

        expect(refused.reason).toBe('timed_out');
        expect(lines(leaky.read('delete-calls'))).toHaveLength(1);
        expect(leaky.read('db')).toBe(
            'local-mine-0123456789|/Users/person/project|cli\nlocal-mine-oneshot-0123|/Users/person/project|oneshot\n'
        );
    });

    test('looks again when the session of a stopped run is not there yet, and gives up after three looks with nothing deleted', async () => {
        const late = standInHermes(HERMES_ANSWER, { sleep: 20, hideLists: 1 });

        await failure(generation(late.program, env(), { timeoutMs: 1500 }).run('hermes', 'x'));

        expect(lines(late.read('list-calls'))).toHaveLength(2);
        expect(lines(late.read('delete-calls'))).toHaveLength(1);

        const never = standInHermes(HERMES_ANSWER, { sleep: 20, hideLists: 99 });

        await failure(generation(never.program, env(), { timeoutMs: 1500 }).run('hermes', 'x'));

        expect(lines(never.read('list-calls'))).toHaveLength(3);
        expect(existsSync(join(never.dir, 'delete-calls'))).toBe(false);
    });

    test('is a provider the choosers list after Copilot, which writes with the model the person set up in it and says so where it says what is sent', () => {
        const hermes = provider('hermes');

        expect(hermes.gitTextPriority).toBe(7);
        expect(hermes.ownModel).toBe(true);
        expect([hermes.commitMessage, hermes.chatTitle].map(capability => capability?.kind)).toEqual([
            'process',
            'process',
        ]);
        expect(hermes.pullRequest?.kind).toBe('comparison');
        expect(hermes.spec.settings?.[0]?.description).toBe(
            'Send the changed files to the model Hermes Agent is set up with to write commit messages'
        );
    });
});
