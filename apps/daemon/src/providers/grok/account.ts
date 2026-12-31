import { join } from 'node:path';

import { runProgram } from '../../process/run';
import { planLabel, text } from '../parse';

import type { AgentUsage, AgentUsageWindow } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead, SignInRead } from '../types';

const WHOAMI_TIMEOUT_MS = 15_000;
const USAGE_TIMEOUT_MS = 15_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Where Grok keeps its login: `GROK_AUTH_PATH`, else `auth.json` in `GROK_HOME` (`~/.grok` unless it is set). The environment of the run decides. */
export function grokAuthPath({ env, home }: Pick<ProbeContext, 'env' | 'home'>): string {
    return env.GROK_AUTH_PATH || join(env.GROK_HOME || join(home, '.grok'), 'auth.json');
}

type Run = { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string };

/**
 * What `grok whoami --format json` says: `isAuthenticated`, and `userInfo` with the e-mail and the first name of the login. It asks no model, and signed out it answers
 * `"status": "unauthenticated"` with exit 0 (2.0.31). `XAI_API_KEY` is not a login to it, so a key is told apart by the caller.
 */
export function parseGrokWhoami(run: Run): SignInRead {
    if (run.error) return { status: 'unknown', detail: "Couldn't start Grok Build" };
    if (run.timedOut) return { status: 'unknown', detail: 'Grok Build did not say who is signed in in time' };

    let answer: Record<string, unknown> | undefined;

    try {
        answer = record(JSON.parse(run.stdout));
    } catch {
        answer = undefined;
    }

    if (typeof answer?.isAuthenticated !== 'boolean') {
        return { status: 'unknown', detail: "Couldn't read the Grok login" };
    }

    if (!answer.isAuthenticated) return { status: 'signed-out' };

    const user = record(answer.userInfo);
    const email = text(user?.email);
    const name = text(user?.firstName);

    return {
        status: 'signed-in',
        account: { method: 'subscription', ...(email ? { email } : name && { name }) },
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
    weekly: { id: 'weekly', label: 'Week' },
    monthly: { id: 'monthly', label: 'Month' },
};

const percent = (value: number) => Math.min(100, Math.max(0, value));

/**
 * The plan usage as windows: the share of the plan's allowance used until it resets (`usedPercent`, over a `period` of `weekly` or `monthly`), and pay-as-you-go spend against its
 * cap when one is set (`payAsYouGo.usedCents` of `limitCents`). The shape is the one Grok's own docs give for `grok usage --json` (`17-sessions.md`, 2.0.31).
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

/** Why there is no number, by the `status` of `grok usage --json`. */
const NO_USAGE: Readonly<Record<string, string>> = {
    managedByTeam: 'Your team manages the Grok usage limits',
    apiKey: 'There are no plan limits: Grok Build is signed in with an API key',
    modelEndpoint: 'There are no plan limits: Grok Build runs on your own model endpoint',
    selfMetered: 'Your team manages the Grok usage limits',
};

/** What `grok usage --json` answered, as usage and the plan's name. Whatever else the program printed stays out of the result. */
export function parseGrokUsage(run: Run, now: number): { usage: AgentUsage; plan?: string } {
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
            return { usage: unavailable(NO_USAGE[String(json.status)] ?? 'Grok Build has no plan usage to show') };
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

    return { usage: { state: 'error', windows: [], detail: "Couldn't read the usage from Grok Build" } };
}

/**
 * Grok Build's account and its own login. `grok login --device-auth` prints one link, on cursor.com and with no code, waits, and ends by itself once the person has signed in
 * there (2.0.31), so it finishes on a server too.
 */
export const grokAccount = {
    login: { args: ['login', '--device-auth'] },
    async read(context): Promise<ProviderRead> {
        const ask = (args: string[], timeoutMs: number) =>
            runProgram(context.program, args, {
                env: context.env,
                cwd: context.cwd,
                timeoutMs,
                signal: context.signal,
            });
        const signIn = parseGrokWhoami(await ask(['whoami', '--format', 'json'], WHOAMI_TIMEOUT_MS));

        // Grok runs on `XAI_API_KEY` when there is no login, which is also how a person without a browser signs in.
        if (signIn.status === 'signed-out' && text(context.env.XAI_API_KEY)) {
            return {
                signIn: {
                    status: 'signed-in',
                    account: { method: 'api-key' },
                    detail: 'Runs on the XAI_API_KEY of its environment',
                },
                usage: unavailable(NO_USAGE.apiKey),
            };
        }

        if (signIn.status !== 'signed-in' || !signIn.account) return { signIn, usage: unavailable() };

        const { usage, plan } = parseGrokUsage(await ask(['usage', '--json'], USAGE_TIMEOUT_MS), context.now());

        return { signIn: { ...signIn, account: { ...signIn.account, ...(plan && { plan }) } }, usage };
    },
} satisfies Pick<Provider, 'login' | 'read'>;
