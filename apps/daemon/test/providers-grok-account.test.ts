import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { grokAccount, grokAuthPath, grokWindows, parseGrokUsage, readGrokLogin } from '../src/providers/grok/account';

import type { ProbeContext } from '../src/providers/types';

const NOW = Date.parse('2026-12-02T22:00:00Z');
const ACCESS_TOKEN = 'ACCESS-TOKEN-7f3a91c2d4';
const REFRESH_TOKEN = 'REFRESH-TOKEN-b81e5a40c6';
const XAI_SCOPE = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
const hours = (count: number) => new Date(NOW + count * 3_600_000).toISOString();

/** An entry of `auth.json` as Grok Build 1.0.98 writes it for a sign-in with an xAI account. */
function login(overrides: Record<string, unknown> = {}) {
    return {
        key: ACCESS_TOKEN,
        auth_mode: 'oidc',
        create_time: hours(-1),
        user_id: '4c0a1f5e-0000-4000-8000-000000000000',
        email: 'ada@example.com',
        first_name: 'Ada',
        principal_type: 'User',
        refresh_token: REFRESH_TOKEN,
        expires_at: hours(5),
        oidc_issuer: 'https://auth.x.ai',
        oidc_client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
        ...overrides,
    };
}

let root: string;
let calls: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-grok-account-'));
    calls = join(root, 'calls.log');
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

/** A fake `grok` that logs how it was called and refuses everything but `usage --json`: a `whoami` or a prompt would be a call to a model. */
function grok(body: string): string {
    const path = join(root, 'grok');

    writeFileSync(
        path,
        `#!/bin/sh\necho "$@" >> "${calls}"\n[ "$1" = usage ] && [ "$2" = --json ] || exit 99\n${body}\n`
    );
    chmodSync(path, 0o755);

    return path;
}

const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);

function writeAuth(store: unknown, path = join(root, 'home', '.grok', 'auth.json')) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof store === 'string' ? store : JSON.stringify(store));
}

/** What Grok Build 1.0.98 answers to `grok usage --json` outside its own screen. */
const SHELL_ROUTE =
    'echo "Error: \\`grok usage\\` can\'t show your plan\'s usage here yet. Run /usage inside grok instead." >&2; exit 1';

function context(overrides: Partial<ProbeContext> = {}): ProbeContext {
    return {
        program: overrides.program ?? grok(SHELL_ROUTE),
        env: { PATH: process.env.PATH ?? '' },
        cwd: root,
        fetch: (async () => new Response('{}')) as unknown as typeof fetch,
        now: () => NOW,
        platform: 'darwin',
        home: join(root, 'home'),
        ...overrides,
    };
}

const read = (overrides?: Partial<ProbeContext>) => grokAccount.read(context(overrides));

/** Nothing of a login that would let somebody sign in as the person may be in what a read returns. */
const expectNoSecrets = (value: unknown) => {
    const text = JSON.stringify(value);

    expect(text).not.toContain(ACCESS_TOKEN);
    expect(text).not.toContain(REFRESH_TOKEN);
};

describe('sign-in state of Grok Build', () => {
    test('signed in as the account in auth.json, with the usage unavailable for a reason and no model asked', async () => {
        writeAuth({ [XAI_SCOPE]: login() });

        const result = await read();

        expect(result.signIn).toEqual({
            status: 'signed-in',
            account: { method: 'subscription', email: 'ada@example.com' },
        });
        expect(result.usage).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'Grok Build shows its plan usage only in its own screen, with /usage',
        });
        expect(called()).toEqual(['usage --json']);
        expectNoSecrets(result);
    });

    test('an access token that ran out is still a sign-in while a refresh token can renew it', async () => {
        writeAuth({ [XAI_SCOPE]: login({ expires_at: hours(-3) }) });

        expect((await read()).signIn).toMatchObject({ status: 'signed-in', account: { email: 'ada@example.com' } });
    });

    test('an access token that ran out with nothing to renew it is signed out and says so', async () => {
        writeAuth({ [XAI_SCOPE]: login({ expires_at: hours(-3), refresh_token: undefined }) });

        const result = await read();

        expect(result.signIn).toEqual({ status: 'signed-out', detail: 'The Grok login has expired, sign in again' });
        expect(result.usage).toEqual({ state: 'unavailable', windows: [] });
        expect(called()).toEqual([]);
    });

    test('a login without expires_at lasts 30 days from its creation, as it does for Grok', () => {
        const env = {};
        const home = join(root, 'home');

        writeAuth({
            [XAI_SCOPE]: login({ expires_at: undefined, refresh_token: undefined, create_time: hours(-24 * 29) }),
        });
        expect(readGrokLogin({ env, home, now: () => NOW }).kind).toBe('account');

        writeAuth({
            [XAI_SCOPE]: login({ expires_at: undefined, refresh_token: undefined, create_time: hours(-24 * 31) }),
        });
        expect(readGrokLogin({ env, home, now: () => NOW }).kind).toBe('expired');
    });

    test('signed out with no auth.json, an empty one, or only the legacy login Grok itself ignores, and nothing is run', async () => {
        expect((await read()).signIn).toEqual({ status: 'signed-out' });

        writeAuth('');
        expect((await read()).signIn).toEqual({ status: 'signed-out' });

        writeAuth({ 'https://accounts.x.ai/sign-in': login({ auth_mode: 'web_login' }), other: login({ key: '' }) });
        expect((await read()).signIn).toEqual({ status: 'signed-out' });
        expect(called()).toEqual([]);
    });

    test('an auth.json that cannot be read is unknown, not signed out', async () => {
        writeAuth(`{"${XAI_SCOPE}": {"key": "${ACCESS_TOKEN}"`);

        const result = await read();

        expect(result.signIn).toEqual({ status: 'unknown', detail: "Couldn't read the Grok login" });
        expect(result.usage.state).toBe('unavailable');
        expectNoSecrets(result);

        writeAuth('[]');
        expect((await read()).signIn.status).toBe('unknown');
    });

    test('a plain API key login has no plan to read, and the usage is not asked', async () => {
        writeAuth({ 'xai::api_key': login({ auth_mode: 'api_key', email: undefined, oidc_issuer: undefined }) });

        const result = await read();

        expect(result.signIn).toEqual({
            status: 'signed-in',
            account: { method: 'api-key' },
            detail: 'Signed in with an API key',
        });
        expect(result.usage).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'There are no plan limits: Grok Build is signed in with an API key',
        });
        expect(called()).toEqual([]);
        expectNoSecrets(result);
    });

    test('XAI_API_KEY signs Grok in when there is no usable login, and a login comes first', async () => {
        const env = { PATH: process.env.PATH ?? '', XAI_API_KEY: 'xai-secret-key-value' };

        const keyed = await read({ env });

        expect(keyed.signIn).toMatchObject({ status: 'signed-in', account: { method: 'api-key' } });
        expect(JSON.stringify(keyed)).not.toContain('xai-secret-key-value');
        expect(called()).toEqual([]);

        writeAuth({ [XAI_SCOPE]: login() });
        expect((await read({ env })).signIn).toMatchObject({
            status: 'signed-in',
            account: { email: 'ada@example.com' },
        });
    });

    test('GROK_HOME and GROK_AUTH_PATH move the file, as they do for Grok', async () => {
        const env = { PATH: process.env.PATH ?? '' };
        const home = join(root, 'home');

        expect(grokAuthPath({ env, home })).toBe(join(home, '.grok', 'auth.json'));
        expect(grokAuthPath({ env: { ...env, GROK_HOME: join(root, 'grok-home') }, home })).toBe(
            join(root, 'grok-home', 'auth.json')
        );

        writeAuth({ [XAI_SCOPE]: login() }, join(root, 'elsewhere', 'login.json'));
        expect(
            (await read({ env: { ...env, GROK_AUTH_PATH: join(root, 'elsewhere', 'login.json') } })).signIn
        ).toMatchObject({ status: 'signed-in' });
    });

    test('the xAI login wins over another, an account name stands in for a missing e-mail, a team name is the organization', () => {
        const env = {};
        const home = join(root, 'home');

        writeAuth({
            'https://acme.okta.com::0oa1': login({ email: 'sso@acme.test', oidc_issuer: 'https://acme.okta.com' }),
            [XAI_SCOPE]: login({ email: undefined, team_name: 'Analytical Engines' }),
            'xai::api_key': login({ auth_mode: 'api_key' }),
        });
        expect(readGrokLogin({ env, home, now: () => NOW })).toEqual({
            kind: 'account',
            account: { method: 'subscription', name: 'Ada', organization: 'Analytical Engines' },
        });

        writeAuth({ 'https://acme.okta.com::0oa1': login({ oidc_issuer: 'https://acme.okta.com' }) });
        expect(readGrokLogin({ env, home, now: () => NOW })).toEqual({
            kind: 'account',
            account: { method: 'other', email: 'ada@example.com' },
        });
    });

    test('a login minted by the person’s own command is not read for its age', () => {
        writeAuth({ [XAI_SCOPE]: login({ auth_mode: 'external', expires_at: hours(-90), refresh_token: undefined }) });

        expect(readGrokLogin({ env: {}, home: join(root, 'home'), now: () => NOW }).kind).toBe('account');
    });
});

describe('usage of Grok Build', () => {
    const asked = (stdout: string) => read({ program: grok(`cat <<'EOF'\n${stdout}\nEOF`) });

    test('shows the plan windows and the plan name when the program prints them as data', async () => {
        writeAuth({ [XAI_SCOPE]: login() });

        const result = await asked(
            JSON.stringify({
                status: 'ok',
                plan: 'super_grok',
                period: 'weekly',
                usedPercent: 42.5,
                resetsAt: '2026-12-07T00:00:00Z',
                payAsYouGo: { usedCents: 250, limitCents: 1000 },
            })
        );

        expect(result.usage).toEqual({
            state: 'ok',
            fetchedAt: NOW,
            windows: [
                {
                    id: 'weekly',
                    kind: 'quota',
                    label: 'Week',
                    usedPercent: 42.5,
                    resetsAt: Date.parse('2026-12-07T00:00:00Z'),
                },
                {
                    id: 'pay-as-you-go',
                    kind: 'spend',
                    label: 'Pay as you go',
                    usedPercent: 25,
                    resetsAt: Date.parse('2026-12-07T00:00:00Z'),
                },
            ],
        });
        expect(result.signIn).toEqual({
            status: 'signed-in',
            account: { method: 'subscription', email: 'ada@example.com', plan: 'Super Grok' },
        });
        expect(called()).toEqual(['usage --json']);
    });

    test('is not shown as a number when the answer holds none', async () => {
        writeAuth({ [XAI_SCOPE]: login() });

        expect((await asked('{"status":"ok","plan":"free"}')).usage).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'Grok Build reported no limits for this plan',
        });
        expect((await asked('{"status":"unauthenticated"}')).usage).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'Grok Build has no plan usage to show',
        });
    });

    test('says why from the sentences Grok prints, and never repeats what it printed', async () => {
        writeAuth({ [XAI_SCOPE]: login() });

        const team = await read({ program: grok('echo "Usage limits are managed by your team."') });

        expect(team.usage).toEqual({
            state: 'unavailable',
            windows: [],
            detail: 'Your team manages the Grok usage limits',
        });

        const old = await read({
            program: grok('echo "Error: Grok\'s background service can\'t report usage yet" >&2; exit 1'),
        });

        expect(old.usage.detail).toBe("Grok's background service is too old to report usage");

        const out = await read({ program: grok('echo "You are not signed in" >&2; exit 1') });

        expect(out.usage.detail).toBe('Grok Build says it is not signed in, so the limits are not shown');
        expect(out.signIn.status).toBe('signed-in');
    });

    test('is an error that keeps no output of the program when the program fails in a way it has no sentence for', async () => {
        writeAuth({ [XAI_SCOPE]: login() });

        const result = await read({
            program: grok(`echo "token ${ACCESS_TOKEN} rejected, refresh ${REFRESH_TOKEN}" >&2; exit 3`),
        });

        expect(result.usage).toEqual({
            state: 'error',
            windows: [],
            detail: "Couldn't read the usage from Grok Build",
        });
        expect(result.signIn.status).toBe('signed-in');
        expectNoSecrets(result);
    });

    test('is an error when the program cannot be started, and the sign-in stays what the file says', async () => {
        writeAuth({ [XAI_SCOPE]: login() });

        const result = await read({ program: join(root, 'no-such-grok') });

        expect(result.signIn.status).toBe('signed-in');
        expect(result.usage).toEqual({ state: 'error', windows: [], detail: "Couldn't start Grok Build" });
    });
});

describe('parsing what Grok printed', () => {
    const ran = (stdout: string, stderr = '', code: number | null = 0) => ({ code, stdout, stderr, timedOut: false });

    test('windows: a period names the window, the percent is kept inside 0 to 100, a reset can be seconds or milliseconds', () => {
        expect(grokWindows({ period: 'daily', usedPercent: 130, resetsAt: 1_796_000_000 })).toEqual([
            { id: 'daily', kind: 'quota', label: 'Day', usedPercent: 100, resetsAt: 1_796_000_000_000 },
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

    test('JSON wins over the exit code, and plain text that is no sentence of Grok’s is an error', () => {
        expect(parseGrokUsage(ran('{"status":"ok","usedPercent":3}', '', 1), NOW).usage.state).toBe('ok');
        expect(parseGrokUsage(ran('hello'), NOW).usage).toEqual({
            state: 'error',
            windows: [],
            detail: "Couldn't read the usage from Grok Build",
        });
    });
});
