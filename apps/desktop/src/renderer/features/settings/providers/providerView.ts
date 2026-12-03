import type { AgentInfo, AgentNode, AgentNodeJob, AgentSignInSession, AgentUsageWindow } from '@clowdy/protocol';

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

/**
 * The window a provider is summed up by: its nearest limit, the first of the plan's own windows (not a scoped one, see `isScopedWindow`).
 * The daemon lists a plan's windows shortest first, so this is the session of Claude and the 5-hour window of Codex, shown whatever its
 * percent: a session at zero is still the limit that comes next, and a weekly one that happens to be fuller is not.
 * One model's limit says little about the plan, so a scoped window is left out, and so is spend (`isSpendWindow`) unless the plan has
 * no quota to show, as when Cursor reports no plan percent: spend is then all there is.
 * Nothing when there is no measurement to show: nobody is signed in, the usage is unavailable, the read failed and kept
 * no windows, or it has no window of the plan. A failed read that kept windows shows those.
 */
export function headlineWindow(agent: AgentInfo): AgentUsageWindow | undefined {
    const windows = readableWindows(agent);

    if (!windows) return undefined;

    const own = windows.filter(window => !isScopedWindow(agent, window));

    return own.find(window => !isSpendWindow(window)) ?? own[0];
}

/**
 * The longer plan window drawn as a line under the badge: the second quota, after the nearest one (`headlineWindow`).
 * The daemon lists a plan's windows shortest first, so this is the week of Claude and of Codex.
 * Drawn only from 60% used (`USAGE_WEEKLY_MARK_PERCENT`) and when it is ahead of the nearest window. A week that is
 * behind the session says nothing the badge's number does not already say, and a quiet week is left off the chip.
 */
export function weeklyMark(agent: AgentInfo): AgentUsageWindow | undefined {
    const windows = readableWindows(agent);

    if (!windows) return undefined;

    const quotas = windows.filter(window => isPlanQuota(agent, window));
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
    if (agent.status === 'missing') {
        return {
            text: agent.overrides?.path ? 'Program not found' : 'Not installed',
            tone: 'warning',
            detail: agent.detail,
        };
    }

    if (agent.status === 'needs-runtime') {
        return { text: 'Needs Bun to start', tone: 'warning', detail: agent.detail };
    }

    const { signIn } = agent;

    if (signIn?.status === 'signed-in') {
        const { account } = signIn;
        const text =
            (account?.email ? `Signed in as ${account.email}` : undefined) ??
            (account?.name ? `Signed in as ${account.name}` : undefined) ??
            (account?.method === 'api-key' ? 'Signed in with an API key' : 'Signed in');

        return { text, plan: account?.plan, tone: 'default', detail: signIn.detail };
    }

    if (agent.status === 'disabled') {
        return { text: 'Turned off in Clowdy', tone: 'muted' };
    }

    if (!signIn) {
        return { text: 'Sign-in status unavailable', tone: 'muted' };
    }

    if (signIn.status === 'signed-out') {
        return { text: 'Not signed in', tone: 'warning', detail: signIn.detail };
    }

    return { text: 'Could not tell who is signed in', tone: 'muted', detail: signIn.detail };
}

/** A sign-in the daemon is still running. */
export function isSignInRunning(
    session: AgentSignInSession | undefined
): session is AgentSignInSession & { step: 'starting' | 'waiting' } {
    return session?.step === 'starting' || session?.step === 'waiting';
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
            return { ok: false, message: `Line ${index + 1} is not KEY=VALUE` };
        }

        env[key] = line.slice(equals + 1).trim();
    }

    return { ok: true, env };
}

/** What the Providers page says of the Node.js the selected environment needs, which is one thing for the environment (see `AgentNode`). */
export interface NodeNotice {
    /** Which clients wait for it and why; absent when the notice only reports the install that ran. */
    text?: string;
    /** Whether the Install Node.js button is offered now. */
    canInstall: boolean;
    job?: AgentNodeJob;
}

/** `Pi`, `Pi and Kimi Code`, `Pi, Kimi Code and Codex`, `Pi, Kimi Code and 2 more`. */
function namesOf(names: readonly string[]): string {
    if (names.length <= 3)
        return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

    return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

/** What a client that npm installs says it needs, as a phrase for its own card: `Needs Node.js 22.19.0 or newer, and this environment has 18.19.1`. */
export function nodeNeed(node: AgentNode): string {
    return `Needs Node.js${node.required ? ` ${node.required} or newer` : ''}, and this environment has ${node.state === 'old' && node.found ? node.found : 'none'}`;
}

/**
 * The clients Clowdy installs or updates with npm that the environment cannot serve (`agent.node.state` is not `ready`), as one notice with one action, and the install that
 * ran or runs. Nothing when no client waits for a Node.js and no install shows.
 */
export function nodeNotice(agents: readonly AgentInfo[]): NodeNotice | undefined {
    const waiting = agents.filter(
        agent =>
            agent.node &&
            agent.node.state !== 'ready' &&
            (agent.canInstall || (agent.canUpdate && !agent.updateCommand))
    );
    const job = agents.find(agent => agent.node?.job)?.node?.job;

    if (waiting.length === 0 && !job) return undefined;

    const required = waiting
        .map(agent => agent.node?.required)
        .filter((version): version is string => !!version)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .at(-1);
    const found = waiting.find(agent => agent.node?.state === 'old' && agent.node.found)?.node?.found;
    const names = namesOf(waiting.map(agent => agent.name));
    const verb = waiting.length === 1 ? 'needs' : 'need';

    return {
        ...(waiting.length > 0 && {
            text: `${names} ${verb} Node.js${required ? ` ${required} or newer` : ''}, and this environment has ${found ?? 'none'}`,
        }),
        canInstall: waiting.some(agent => agent.node?.canInstall),
        ...(job && { job }),
    };
}
