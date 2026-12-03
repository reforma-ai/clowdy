import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { runProgram } from '../../process/run';
import { planLabel, text } from '../parse';

import type { AgentAccount, AgentUsage, AgentUsageWindow } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead, SignInRead } from '../types';

const USAGE_TIMEOUT_MS = 15_000;

/** How long Grok trusts a login that carries no `expires_at`: its own `TOKEN_TTL`, 30 days from `create_time`. */
const LOGIN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The `auth.json` scope of a plain API key login (`grok login --api-key`). The scope of the xAI sign-in is `<issuer>::<client id>`. */
const API_KEY_SCOPE = 'xai::api_key';
const XAI_SCOPE_PREFIX = 'https://auth.x.ai::';
const XAI_ISSUER = /^https:\/\/([\w-]+\.)*x\.ai(\/|$)/;

const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Where Grok keeps its login: `GROK_AUTH_PATH`, else `auth.json` in `GROK_HOME` (`~/.grok` unless it is set). The read's environment decides, as it does for a run. */
export function grokAuthPath({ env, home }: Pick<ProbeContext, 'env' | 'home'>): string {
    return env.GROK_AUTH_PATH || join(env.GROK_HOME || join(home, '.grok'), 'auth.json');
}

/** What `auth.json` says of the login. It holds no more than the shape and the identity: a token is never copied out of it. */
export type GrokLogin =
    /** No file, or no login in it. */
    | { kind: 'none' }
    /** The file is there but cannot be read as a login store. */
    | { kind: 'unreadable' }
    /** An access token that has run out with nothing to renew it. */
    | { kind: 'expired' }
    | { kind: 'api-key' }
    | { kind: 'account'; account: AgentAccount };

/** The end of an access token's life: its `expires_at`, else 30 days from `create_time`; `undefined` when the file says neither. */
function loginEnd(login: Record<string, unknown>): number | undefined {
    const expiresAt = Date.parse(text(login.expires_at) ?? '');
    const createdAt = Date.parse(text(login.create_time) ?? '');

    return Number.isNaN(expiresAt) ? (Number.isNaN(createdAt) ? undefined : createdAt + LOGIN_TTL_MS) : expiresAt;
}

/** The xAI sign-in first, then another issuer's or an auth command's, then a plain API key: the order of what Grok itself would use. */
const scopeRank = (scope: string) => (scope.startsWith(XAI_SCOPE_PREFIX) ? 0 : scope === API_KEY_SCOPE ? 2 : 1);

/**
 * Who Grok Build is signed in as, from `auth.json` alone: nothing is run and no model is asked. The file is a map from scope to login
 * (`key`, `auth_mode`, `email`, `expires_at`, `refresh_token`, ...). The access token lives a few hours and is renewed from `refresh_token`
 * the next time Grok runs, so an expired one is a sign-in only when nothing can renew it. The logins `auth_mode` `web_login` and `grok` are
 * the legacy kind Grok itself ignores.
 */
export function readGrokLogin(context: Pick<ProbeContext, 'env' | 'home' | 'now'>): GrokLogin {
    let store: unknown;

    try {
        const raw = readFileSync(grokAuthPath(context), 'utf8').trim();

        store = raw ? JSON.parse(raw) : {};
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'unreadable' };
    }

    const logins = record(store);

    if (!logins) {
        return { kind: 'unreadable' };
    }

    const usable = Object.entries(logins).flatMap(([scope, value]) => {
        const entry = record(value);

        return entry && text(entry.key) && entry.auth_mode !== 'web_login' && entry.auth_mode !== 'grok'
            ? [[scope, entry] as const]
            : [];
    });
    const login = usable.sort(([a], [b]) => scopeRank(a) - scopeRank(b))[0]?.[1];

    if (!login) {
        return { kind: 'none' };
    }

    if (login.auth_mode === 'api_key') {
        return { kind: 'api-key' };
    }

    const end = loginEnd(login);

    // An `external` login is minted again by the person's own command, which Clowdy does not run: it is not read for its age.
    if (login.auth_mode === 'oidc' && !text(login.refresh_token) && end !== undefined && context.now() >= end) {
        return { kind: 'expired' };
    }

    const email = text(login.email);
    const name = text(login.first_name);
    const organization = text(login.team_name) ?? text(login.organization_name);

    return {
        kind: 'account',
        account: {
            method: XAI_ISSUER.test(text(login.oidc_issuer) ?? '') ? 'subscription' : 'other',
            ...(email && { email }),
            ...(name && !email && { name }),
            ...(organization && { organization }),
        },
    };
}

const number = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** A reset time as epoch milliseconds, from an ISO string or from a count of seconds or milliseconds. */
const epochMs = (value: unknown): number | undefined => {
    const parsed = typeof value === 'string' ? Date.parse(value) : number(value);

    if (parsed === undefined || Number.isNaN(parsed)) {
        return undefined;
    }

    return parsed < 1e12 ? parsed * 1000 : parsed;
};

const PERIODS: Readonly<Record<string, { id: string; label: string }>> = {
    daily: { id: 'daily', label: 'Day' },
    weekly: { id: 'weekly', label: 'Week' },
    monthly: { id: 'monthly', label: 'Month' },
};

const percent = (value: number) => Math.min(100, Math.max(0, value));

/**
 * The plan usage as windows: the share of the plan's allowance used until it resets (`usedPercent`, over a `period` of `daily`, `weekly` or
 * `monthly`), and pay-as-you-go spend against its cap when one is set (`payAsYouGo.usedCents` of `limitCents`). This is the shape another
 * client reads from `grok usage --json`; no plan that reports usage has been seen here, so a shape that does not match gives no windows and
 * the read says there is nothing to show, never a zero.
 */
export function grokWindows(usage: Record<string, unknown>): AgentUsageWindow[] {
    const windows: AgentUsageWindow[] = [];
    const resetsAt = epochMs(usage.resetsAt);
    const used = number(usage.usedPercent);
    const period = typeof usage.period === 'string' ? PERIODS[usage.period] : undefined;

    if (used !== undefined) {
        windows.push({
            id: period?.id ?? 'plan',
            kind: 'quota',
            label: period?.label ?? 'Plan usage',
            usedPercent: percent(used),
            ...(resetsAt !== undefined && { resetsAt }),
        });
    }

    const spend = record(usage.payAsYouGo);
    const [limit, spent] = [number(spend?.limitCents) ?? 0, number(spend?.usedCents) ?? 0];

    if (limit > 0) {
        windows.push({
            id: 'pay-as-you-go',
            kind: 'spend',
            label: 'Pay as you go',
            usedPercent: percent((spent / limit) * 100),
            ...(resetsAt !== undefined && { resetsAt }),
        });
    }

    return windows;
}

const unavailable = (detail?: string): AgentUsage => ({ state: 'unavailable', windows: [], ...(detail && { detail }) });

/** The sentences `grok usage` prints in place of a number, and what to tell a person about each. Only the answer is matched; nothing it printed is passed on. */
const USAGE_SENTENCES: readonly [RegExp, string][] = [
    [/can't show your plan's usage here/i, 'Grok Build shows its plan usage only in its own screen, with /usage'],
    [/can't report usage yet/i, "Grok's background service is too old to report usage"],
    [/limits are managed by your team/i, 'Your team manages the Grok usage limits'],
    [/not signed in/i, 'Grok Build says it is not signed in, so the limits are not shown'],
];

/**
 * What `grok usage --json` answered, as usage and the plan's name. Grok Build 1.0.98 prints an error and exits 1 outside its own screen
 * ("can't show your plan's usage here yet", checked here), and the 1.0.101 alpha's own documentation says the same; that is no usage and not
 * a failure. A build on the daemon route reads it from Grok's background service and prints JSON. Whatever the program printed stays out of the result: a person is told one of the sentences above.
 */
export function parseGrokUsage(
    run: { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string },
    now: number
): { usage: AgentUsage; plan?: string } {
    if (run.error) {
        return { usage: { state: 'error', windows: [], detail: "Couldn't start Grok Build" } };
    }

    if (run.timedOut) {
        return { usage: { state: 'error', windows: [], detail: 'Grok Build did not report the usage in time' } };
    }

    let json: Record<string, unknown> | undefined;

    try {
        json = record(JSON.parse(run.stdout));
    } catch {
        json = undefined;
    }

    if (json) {
        if (json.status !== 'ok') {
            return { usage: unavailable('Grok Build has no plan usage to show') };
        }

        const windows = grokWindows(json);
        const plan = planLabel(text(json.plan));

        return {
            usage:
                windows.length > 0
                    ? { state: 'ok', windows, fetchedAt: now }
                    : unavailable('Grok Build reported no limits for this plan'),
            ...(plan && { plan }),
        };
    }

    const printed = `${run.stdout}\n${run.stderr}`;
    const sentence = USAGE_SENTENCES.find(([pattern]) => pattern.test(printed));

    return {
        usage: sentence
            ? unavailable(sentence[1])
            : { state: 'error', windows: [], detail: "Couldn't read the usage from Grok Build" },
    };
}

/**
 * What the daemon reads of the account Grok Build is signed in with, and the vendor's own device login. Stable 1.0.98 and the 1.0.101
 * alpha have no `whoami` (and a bare `grok whoami` is taken for a prompt, which asks a model), so who is signed in is read from `auth.json`.
 * The usage is `grok usage --json`, which neither build can answer outside its own screen yet.
 */
export const grokAccount = {
    login: { args: ['login', '--device-auth'] },
    async read(context): Promise<ProviderRead> {
        const login = readGrokLogin(context);
        const keyed = Boolean(text(context.env.XAI_API_KEY));

        if (login.kind === 'unreadable') {
            return {
                signIn: { status: 'unknown', detail: "Couldn't read the Grok login" },
                usage: unavailable("Couldn't read the Grok login, so the limits are not shown"),
            };
        }

        // Grok runs on `XAI_API_KEY` when no login can be used, which is also how a person without a browser signs in.
        if (login.kind === 'api-key' || ((login.kind === 'none' || login.kind === 'expired') && keyed)) {
            const signIn: SignInRead = {
                status: 'signed-in',
                account: { method: 'api-key' },
                detail:
                    login.kind === 'api-key'
                        ? 'Signed in with an API key'
                        : 'Runs on the XAI_API_KEY of its environment',
            };

            return { signIn, usage: unavailable('There are no plan limits: Grok Build is signed in with an API key') };
        }

        if (login.kind === 'none' || login.kind === 'expired') {
            return {
                signIn: {
                    status: 'signed-out',
                    ...(login.kind === 'expired' && { detail: 'The Grok login has expired, sign in again' }),
                },
                usage: unavailable(),
            };
        }

        const run = await runProgram(context.program, ['usage', '--json'], {
            env: context.env,
            cwd: context.cwd,
            timeoutMs: USAGE_TIMEOUT_MS,
            signal: context.signal,
        });
        const { usage, plan } = parseGrokUsage(run, context.now());

        return { signIn: { status: 'signed-in', account: { ...login.account, ...(plan && { plan }) } }, usage };
    },
} satisfies Pick<Provider, 'login' | 'read'>;
