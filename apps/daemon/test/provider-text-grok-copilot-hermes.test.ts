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
            'printenv GROK_HOME > "$dir/grok-home"',
            'printenv HOME > "$dir/home"',
            'mkdir -p "$GROK_HOME/sessions/x"',
            'sleep 20',
        ]);
        const refused = await failure(generation(slow.program, grokPerson().env, { timeoutMs: 1500 }).run('grok', 'x'));

        expect(refused.reason).toBe('timed_out');
        expect(existsSync(slow.read('grok-home').trim())).toBe(false);
        expect(existsSync(slow.read('home').trim())).toBe(false);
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
