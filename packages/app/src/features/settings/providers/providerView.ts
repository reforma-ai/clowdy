import * as m from '@clowdy/i18n/messages';

import { i18nDaemon } from '../../../shared/i18nDaemon';

import type { AgentInfo, AgentSignInSession, AgentUsageWindow } from '@clowdy/protocol';

/** The daemon's registered agents, in the order it returns them. */
export function providerAgents(agents: readonly AgentInfo[]): AgentInfo[] {
    return [...agents];
}

/** A provider the person can use now: switched on in Clowdy and installed. The window header shows only these. */
export function isUsableProvider(agent: AgentInfo): boolean {
    return agent.enabled && agent.status === 'ready';
}

/**
 * Whether the window header has anything to say of a provider: a reading of its plan, a read that failed and can be tried again, or a
 * sign-in the person has to make before there is a reading. Nothing for a provider the daemon has no account to read for (Pi, OpenCode, Copilot),
 * one that has no plan limits (an API key, or Grok Build signed in, whose CLI shows its usage only in its own screen), and one that has not been
 * read yet: a badge of just its mark says nothing.
 */
export function hasUsageToShow(agent: AgentInfo): boolean {
    return (
        agent.signIn?.status === 'signed-out' || agent.usage?.state === 'error' || readableWindows(agent) !== undefined
    );
}

/** From this used percent a bar and a badge turn to the warning tone, and from the next one to the danger tone. */
export const USAGE_WARNING_PERCENT = 80;
export const USAGE_DANGER_PERCENT = 90;

/**
 * From this used percent the longer plan window (the week) is drawn under the badge, in the primary color. From 90% the line
 * is red (`USAGE_DANGER_PERCENT`). It skips the warning tone: a yellow line on every badge from 80% is the noise the chip avoids.
 */
export const USAGE_WEEKLY_MARK_PERCENT = 60;

export type UsageTone = 'normal' | 'warning' | 'danger';

/** How much of a window is used, as the whole percent a bar and a badge show: rounded, and kept between 0 and 100. Something that is not a number is no usage. */
export function windowPercent(window: AgentUsageWindow): number {
    return Number.isNaN(window.usedPercent) ? 0 : Math.min(100, Math.max(0, Math.round(window.usedPercent)));
}

/** The tone of a used percent, the same on the Providers page and in the window header. */
export function usageTone(percent: number): UsageTone {
    if (percent >= USAGE_DANGER_PERCENT) return 'danger';

    return percent >= USAGE_WARNING_PERCENT ? 'warning' : 'normal';
}

/**
 * Prefer the provider's classification. For older daemons, infer whether a window is one model's limit, not the plan's: Claude's `weekly:fable` (`Fable`) and Codex's `spark:secondary`.
 * The plan's own windows have no `:` in their id (`session`, `weekly`, `plan`), except Codex's, which are named after its main
 * limit, `codex:primary` and `codex:secondary`: an id that starts with the agent's own id.
 */
function isScopedWindow(agent: AgentInfo, window: AgentUsageWindow): boolean {
    return window.kind ? window.kind === 'scoped' : window.id.includes(':') && !window.id.startsWith(`${agent.id}:`);
}

/**
 * Prefer the provider's classification. For older daemons, infer whether a window is spend: Cursor's `on-demand` (`apps/daemon/src/providers/cursor/account.ts`), the
 * spend against a limit the person set. It is a figure worth showing in the popover, but not the one a badge sums the plan up by.
 */
function isSpendWindow(window: AgentUsageWindow): boolean {
    return window.kind ? window.kind === 'spend' : window.id === 'on-demand';
}

/**
 * The windows of a reading that can be shown. A failed read keeps the last windows, and those stay on show:
 * a dropped reading is the previous measurement, not an empty badge.
 * Nothing when there is no measurement: unavailable, an error that kept no windows, or signed out.
 */
function readableWindows(agent: AgentInfo): readonly AgentUsageWindow[] | undefined {
    const { usage, signIn } = agent;

    if (!usage || usage.state === 'unavailable' || signIn?.status === 'signed-out' || usage.windows.length === 0) {
        return undefined;
    }

    return usage.windows;
}

/** A window of the plan's own quota: not one model's limit (`isScopedWindow`) and not spend (`isSpendWindow`). */
function isPlanQuota(agent: AgentInfo, window: AgentUsageWindow): boolean {
    return !isScopedWindow(agent, window) && !isSpendWindow(window);
}

const KNOWN_DURATION_MINUTES: Readonly<Record<string, number>> = {
    session: 5 * 60,
    'five-hour': 5 * 60,
    'codex:primary': 5 * 60,
    daily: 24 * 60,
    weekly: 7 * 24 * 60,
    'codex:secondary': 7 * 24 * 60,
    monthly: 30 * 24 * 60,
};

function windowDuration(window: AgentUsageWindow): number | undefined {
    if (
        typeof window.durationMinutes === 'number' &&
        Number.isFinite(window.durationMinutes) &&
        window.durationMinutes > 0
    ) {
        return window.durationMinutes;
    }

    return KNOWN_DURATION_MINUTES[window.id];
}

function comparePlanWindows(a: AgentUsageWindow, b: AgentUsageWindow): number {
    const durationA = windowDuration(a);
    const durationB = windowDuration(b);

    if (durationA !== undefined && durationB !== undefined && durationA !== durationB) {
        return durationA - durationB;
    }

    if (
        typeof a.resetsAt === 'number' &&
        Number.isFinite(a.resetsAt) &&
        typeof b.resetsAt === 'number' &&
        Number.isFinite(b.resetsAt) &&
        a.resetsAt !== b.resetsAt
    ) {
        return a.resetsAt - b.resetsAt;
    }

    return 0;
}

/** Plan quota windows ordered nearest/closest first (shortest period, then earliest reset), preserving order when tied or unknown. */
function orderedPlanQuotas(agent: AgentInfo, windows: readonly AgentUsageWindow[]): AgentUsageWindow[] {
    return windows.filter(window => isPlanQuota(agent, window)).sort(comparePlanWindows);
}

/**
 * The window a provider is summed up by: its nearest limit among the plan's own quota windows (not a scoped one, see `isScopedWindow`),
 * chosen by shortest window / earliest reset rather than assuming the provider listed it first.
 * Shown whatever its percent: a session at zero is still the limit that comes next, and a weekly one that happens to be fuller is not.
 * One model's limit says little about the plan, so a scoped window is left out, and so is spend (`isSpendWindow`) unless the plan has
 * no quota to show, as when Cursor reports no plan percent: spend is then all there is.
 * Nothing when there is no measurement to show: nobody is signed in, the usage is unavailable, the read failed and kept
 * no windows, or it has no window of the plan. A failed read that kept windows shows those.
 */
export function headlineWindow(agent: AgentInfo): AgentUsageWindow | undefined {
    const windows = readableWindows(agent);

    if (!windows) return undefined;

    return orderedPlanQuotas(agent, windows)[0] ?? windows.find(window => !isScopedWindow(agent, window));
}

/**
 * The longer plan window drawn as a line under the badge: the second quota, after the nearest one (`headlineWindow`).
 * Drawn only from 60% used (`USAGE_WEEKLY_MARK_PERCENT`) and when it is ahead of the nearest window. A week that is
 * behind the session says nothing the badge's number does not already say, and a quiet week is left off the chip.
 */
export function weeklyMark(agent: AgentInfo): AgentUsageWindow | undefined {
    const windows = readableWindows(agent);

    if (!windows) return undefined;

    const quotas = orderedPlanQuotas(agent, windows);
    const longer = quotas[1];

    if (!longer || !quotas[0]) return undefined;

    const used = windowPercent(longer);

    if (used < USAGE_WEEKLY_MARK_PERCENT || used <= windowPercent(quotas[0])) return undefined;

    return longer;
}

/**
 * The fullest limit of a single model, once it is at the danger tone, and only while no plan quota is there yet.
 * The badge keeps the plan's number; the dot says a model window (Claude's Fable, Codex's Spark) is the one that is hot.
 */
export function scopedHotWindow(agent: AgentInfo): AgentUsageWindow | undefined {
    const windows = readableWindows(agent);

    if (!windows) return undefined;

    const quotas = windows.filter(window => isPlanQuota(agent, window));

    if (quotas.some(window => windowPercent(window) >= USAGE_DANGER_PERCENT)) return undefined;

    let hottest: AgentUsageWindow | undefined;

    for (const window of windows) {
        if (!isScopedWindow(agent, window) || windowPercent(window) < USAGE_DANGER_PERCENT) continue;

        if (!hottest || windowPercent(window) > windowPercent(hottest)) hottest = window;
    }

    return hottest;
}

/** What the line under a card's title says: who is signed in, or why there is nobody to show. */
export interface AccountLine {
    text: string;
    /** The plan badge, for an account. */
    plan?: string;
    tone: 'default' | 'muted' | 'warning';
    /** A second, muted line: why, or what to do. */
    detail?: string;
}

/** Who is signed in to `agent`, or what is wrong, as one line for a person. */
export function accountLine(agent: AgentInfo): AccountLine {
    const detail = agent.detail ? i18nDaemon(agent.detail, agent.detailMessage) : undefined;

    if (agent.status === 'missing') {
        if (agent.overrides?.path) {
            return {
                text: m.desktop_program_not_found(),
                tone: 'warning',
                detail,
            };
        }

        return {
            text:
                agent.canInstall || agent.canInstallGlobally
                    ? m.desktop_not_installed_turn_on_to_install()
                    : m.desktop_connections_not_installed(),
            tone: 'muted',
            detail,
        };
    }

    if (agent.status === 'needs-runtime') {
        return { text: m.desktop_needs_bun_to_start(), tone: 'warning', detail };
    }

    const { signIn } = agent;
    const signInDetail = signIn?.detail ? i18nDaemon(signIn.detail, signIn.detailMessage) : undefined;

    if (signIn?.status === 'signed-in') {
        const { account } = signIn;
        const identity = account?.email || account?.name;
        const text = identity
            ? m.desktop_connections_signed_in_as_v0({ v0: identity })
            : account?.method === 'api-key'
              ? m.desktop_settings_account_signed_in_api_key()
              : m.desktop_signed_in();

        return { text, plan: account?.plan, tone: 'default', detail: signInDetail };
    }

    if (agent.status === 'disabled') {
        return { text: m.desktop_turned_off_in_clowdy(), tone: 'muted' };
    }

    if (!signIn) {
        return { text: m.desktop_sign_in_status_unavailable(), tone: 'muted' };
    }

    if (signIn.status === 'signed-out') {
        return { text: m.desktop_not_signed_in(), tone: 'warning', detail: signInDetail };
    }

    return { text: m.desktop_could_not_tell_who_is_signed_in(), tone: 'muted', detail: signInDetail };
}

/** A sign-in the daemon is still running. */
export function isSignInRunning<S extends Pick<AgentSignInSession, 'step'>>(
    session: S | undefined
): session is S & { step: 'starting' | 'waiting' } {
    return session?.step === 'starting' || session?.step === 'waiting';
}

/** The site each agent's sign-in opens, by the name a person knows it under. */
const SIGN_IN_SITES: Readonly<Record<string, string>> = {
    antigravity: 'Google',
    claude: 'Claude',
    codex: 'OpenAI',
    copilot: 'GitHub',
    cursor: 'Cursor',
    grok: 'Grok',
    hermes: 'Nous Portal',
    kimi: 'Kimi',
};

/** The name of the site the agent's sign-in opens; nothing for an agent Clowdy does not know, whose texts say "page". */
export function signInSite(agentId: string): string | undefined {
    return Object.hasOwn(SIGN_IN_SITES, agentId) ? SIGN_IN_SITES[agentId] : undefined;
}

/** The environment as the editor shows it: `KEY=VALUE`, one per line, in key order. */
export function formatEnv(env: Record<string, string>): string {
    return Object.entries(env)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
}

export type ParsedEnv = { ok: true; env: Record<string, string> } | { ok: false; message: string };

/** `KEY=VALUE` lines to an environment. Blank lines and `#` comments are skipped; the value is everything after the first `=`. */
export function parseEnv(text: string): ParsedEnv {
    const env: Record<string, string> = {};
    const lines = text.split(/\r?\n/);

    for (const [index, raw] of lines.entries()) {
        const line = raw.trim();

        if (!line || line.startsWith('#')) continue;

        const equals = line.indexOf('=');
        const key = equals === -1 ? '' : line.slice(0, equals).trim();

        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            return { ok: false, message: m.desktop_line_number_is_not_key_value({ number: index + 1 }) };
        }

        env[key] = line.slice(equals + 1).trim();
    }

    return { ok: true, env };
}
