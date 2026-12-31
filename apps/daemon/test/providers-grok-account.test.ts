import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { grokAccount, grokAuthPath, grokWindows, parseGrokUsage } from '../src/providers/grok/account';

import type { ProbeContext } from '../src/providers/types';

const NOW = Date.parse('2026-12-31T04:00:00Z');

/** `grok whoami --format json` of 2.0.31 signed out, as it printed it. */
const SIGNED_OUT = {
    status: 'unauthenticated',
    isAuthenticated: false,
    hasAccessToken: false,
    hasRefreshToken: false,
    message: 'Not logged in',
};
/** The same signed in: the shape of the client it was merged with, which answers the signed-out call with the same keys. */
const SIGNED_IN = {
    status: 'authenticated',
    isAuthenticated: true,
    hasAccessToken: true,
    hasRefreshToken: true,
    userInfo: { email: 'ada@example.com', userId: 1, firstName: 'Ada', createdAt: '2026-01-01T00:00:00Z' },
};
/** The example of `grok usage --json` in Grok's own docs. */
const USAGE = {
    status: 'ok',
    plan: 'Pro',
    period: 'weekly',
    usedPercent: 42.5,
    resetsAt: '2027-01-04T00:00:00Z',
    payAsYouGo: { mode: 'disabled' },
    partialFailure: null,
};

let root: string;
let calls: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-grok-account-'));
    calls = join(root, 'calls.log');
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

const print = (value: unknown) => `cat <<'EOF'\n${typeof value === 'string' ? value : JSON.stringify(value)}\nEOF`;

/** A fake `grok` that logs how it was called and answers only `whoami --format json` and `usage --json`: anything else could be a prompt. */
function grok(whoami: string, usage = print(USAGE)): string {
    const path = join(root, 'grok');

    writeFileSync(
        path,
        `#!/bin/sh\necho "$@" >> "${calls}"\ncase "$*" in\n"whoami --format json")\n${whoami}\n;;\n"usage --json")\n${usage}\n;;\n*) exit 99 ;;\nesac\n`
    );
    chmodSync(path, 0o755);

    return path;
}

const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);

const read = (program: string, env: Record<string, string> = {}) =>
    grokAccount.read({
        program,
        env: { PATH: process.env.PATH ?? '', ...env },
        cwd: root,
        fetch: (async () => new Response('{}')) as unknown as typeof fetch,
        now: () => NOW,
        platform: 'darwin',
        home: join(root, 'home'),
    } satisfies ProbeContext);

describe('the account of Grok Build', () => {
    test('is who `grok whoami` says, with the plan and its usage', async () => {
        expect(await read(grok(print(SIGNED_IN)))).toEqual({
            signIn: {
                status: 'signed-in',
                account: { method: 'subscription', email: 'ada@example.com', plan: 'Pro' },
            },
            usage: {
                state: 'ok',
                fetchedAt: NOW,
                windows: [
                    {
                        id: 'weekly',
                        kind: 'quota',
                        label: 'Week',
                        usedPercent: 42.5,
                        resetsAt: Date.parse('2027-01-04T00:00:00Z'),
                    },
                ],
            },
        });
        expect(called()).toEqual(['whoami --format json', 'usage --json']);
    });

    test('is named by the first name when there is no e-mail', async () => {
        const result = await read(grok(print({ ...SIGNED_IN, userInfo: { firstName: 'Ada' } })));

        expect(result.signIn.account).toMatchObject({ method: 'subscription', name: 'Ada' });
    });

    test('is signed out when it says so, and the usage is not asked', async () => {
        expect(await read(grok(print(SIGNED_OUT)))).toEqual({
            signIn: { status: 'signed-out' },
            usage: { state: 'unavailable', windows: [] },
        });
        expect(called()).toEqual(['whoami --format json']);
    });

    test('is XAI_API_KEY when there is no login, and a login comes first', async () => {
        const env = { XAI_API_KEY: 'xai-secret-key-value' };
        const keyed = await read(grok(print(SIGNED_OUT)), env);

        expect(keyed.signIn).toMatchObject({ status: 'signed-in', account: { method: 'api-key' } });
        expect(keyed.usage.detail).toBe('There are no plan limits: Grok Build is signed in with an API key');
        expect(JSON.stringify(keyed)).not.toContain('xai-secret-key-value');

        expect((await read(grok(print(SIGNED_IN)), env)).signIn.account?.email).toBe('ada@example.com');
    });

    test('is unknown, never signed out, when the answer cannot be read or the program cannot be started', async () => {
        const broken = await read(grok('echo "token ACCESS-TOKEN rejected"; exit 3'));

        expect(broken.signIn).toEqual({ status: 'unknown', detail: "Couldn't read the Grok login" });
        expect(JSON.stringify(broken)).not.toContain('ACCESS-TOKEN');
        expect((await read(join(root, 'no-such-grok'))).signIn).toEqual({
            status: 'unknown',
            detail: "Couldn't start Grok Build",
        });
    });

    test('stays signed in when only the usage cannot be read', async () => {
        const result = await read(grok(print(SIGNED_IN), 'echo "ACCESS-TOKEN rejected" >&2; exit 1'));

        expect(result.signIn.status).toBe('signed-in');
        expect(result.usage).toEqual({
            state: 'error',
            windows: [],
            detail: "Couldn't read the usage from Grok Build",
        });
    });
});

test('GROK_HOME and GROK_AUTH_PATH move the login file, as they do for Grok', () => {
    const home = join(root, 'home');

    expect(grokAuthPath({ env: {}, home })).toBe(join(home, '.grok', 'auth.json'));
    expect(grokAuthPath({ env: { GROK_HOME: '/elsewhere' }, home })).toBe(join('/elsewhere', 'auth.json'));
    expect(grokAuthPath({ env: { GROK_HOME: '/elsewhere', GROK_AUTH_PATH: '/login.json' }, home })).toBe('/login.json');
});

describe('parsing what Grok printed', () => {
    const ran = (stdout: string, stderr = '', code: number | null = 0) => ({ code, stdout, stderr, timedOut: false });

    test('windows: a period names the window, the percent is kept inside 0 to 100, a reset can be seconds or milliseconds', () => {
        expect(grokWindows({ period: 'weekly', usedPercent: 130, resetsAt: 1_796_000_000 })).toEqual([
            { id: 'weekly', kind: 'quota', label: 'Week', usedPercent: 100, resetsAt: 1_796_000_000_000 },
        ]);
        expect(grokWindows({ period: 'monthly', usedPercent: -4, resetsAt: 1_796_000_000_000 })).toEqual([
            { id: 'monthly', kind: 'quota', label: 'Month', usedPercent: 0, resetsAt: 1_796_000_000_000 },
        ]);
        expect(grokWindows({ usedPercent: 10 })).toEqual([
            { id: 'plan', kind: 'quota', label: 'Plan usage', usedPercent: 10 },
        ]);
        expect(grokWindows({ usedPercent: '10', payAsYouGo: { usedCents: 5, limitCents: 0 } })).toEqual([]);
    });

    test('a timeout is an error and is told apart from a program that was never there', () => {
        expect(parseGrokUsage({ ...ran(''), timedOut: true, code: null }, NOW).usage).toEqual({
            state: 'error',
            windows: [],
            detail: 'Grok Build did not report the usage in time',
        });
        expect(parseGrokUsage({ ...ran(''), error: 'ENOENT', code: null }, NOW).usage.detail).toBe(
            "Couldn't start Grok Build"
        );
    });

    test('JSON wins over the exit code, and plain text is an error', () => {
        expect(parseGrokUsage(ran('{"status":"ok","usedPercent":3}', '', 1), NOW).usage.state).toBe('ok');
        expect(parseGrokUsage(ran('hello'), NOW).usage).toEqual({
            state: 'error',
            windows: [],
            detail: "Couldn't read the usage from Grok Build",
        });
    });

    test('says why there is no number, by the status Grok gives', () => {
        const detail = (answer: unknown) => parseGrokUsage(ran(JSON.stringify(answer)), NOW).usage;

        expect(detail({ status: 'managedByTeam' })).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'Your team manages the Grok usage limits',
        });
        expect(detail({ status: 'noBillingData' }).detail).toBe('Grok Build has no plan usage to show');
        expect(detail({ status: 'ok', plan: 'Free', usedPercent: null }).detail).toBe(
            'Grok Build reported no limits for this plan'
        );
    });

    test('pay-as-you-go is a window only when it has a cap', () => {
        expect(grokWindows({ payAsYouGo: { mode: 'limited', usedCents: 250, limitCents: 1000 } })).toEqual([
            { id: 'pay-as-you-go', kind: 'spend', label: 'Pay as you go', usedPercent: 25 },
        ]);
        expect(grokWindows({ payAsYouGo: { mode: 'unlimited', usedCents: 250 } })).toEqual([]);
    });
});
