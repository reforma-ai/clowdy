import type { AgentInfo, AgentUsageWindow } from './agents';

/** Older daemons named scoped windows with a colon. The main Codex windows start with the provider id. */
export function isScopedUsageWindow(agentId: string, window: AgentUsageWindow): boolean {
    return window.kind ? window.kind === 'scoped' : window.id.includes(':') && !window.id.startsWith(`${agentId}:`);
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-');

type ProviderUsage = Pick<AgentInfo, 'id' | 'usage'>;

function activeQuotas({ id, usage }: ProviderUsage, now: number) {
    const reading = usage?.state === 'ok' ? usage.windows : [];
    // The badge group on legacy Antigravity snapshots has no family name in its id. The scoped group identifies it.
    let legacyMainFamilies: string[] | undefined;
    if (id === 'antigravity') {
        if (reading.some(window => window.id.endsWith(':gemini-models'))) legacyMainFamilies = ['claude', 'gpt'];
        else if (reading.some(window => window.id.endsWith(':claude-and-gpt-models'))) legacyMainFamilies = ['gemini'];
    }

    return reading.flatMap(window => {
        if (window.kind === 'spend' || (window.resetsAt !== undefined && window.resetsAt <= now)) return [];

        let scopes: string[] | undefined;
        if (window.modelFamilies?.length) scopes = window.modelFamilies.map(normalize);
        else if (!isScopedUsageWindow(id, window)) scopes = legacyMainFamilies;
        else if (legacyMainFamilies && window.id.endsWith(':claude-and-gpt-models')) scopes = ['claude', 'gpt'];
        else {
            scopes = [...window.id.split(':'), window.label]
                .map(scope => normalize(scope).replace(/-models$/, ''))
                .filter(scope => scope && !['weekly', 'week', 'session', 'primary', 'secondary'].includes(scope));
        }

        return [{ window, scopes }];
    });
}

/** Whether a live quota needs a model to determine whether it applies. */
export function hasModelQuota(provider: ProviderUsage, now = Date.now()): boolean {
    return activeQuotas(provider, now).some(quota => quota.scopes !== undefined);
}

/**
 * Availability from the tightest applicable quota, between zero and one. Undefined when there is no current
 * quota reading for the model. Shared windows apply to every model. Scoped windows apply to matching models.
 */
export function providerQuotaWeight(
    provider: ProviderUsage,
    model: string | undefined,
    reduce = 80,
    stop = 100,
    now = Date.now()
): number | undefined {
    const name = model ? normalize(model) : undefined;
    const matches = (scope: string) => name !== undefined && `-${name}-`.includes(`-${scope}-`);
    const quotas = activeQuotas(provider, now).filter(({ scopes }) => !scopes || scopes.some(matches));
    if (quotas.length === 0) return undefined;

    return Math.min(
        1,
        ...quotas.map(({ window }) => {
            const used = Math.max(0, window.usedPercent);
            if (used >= stop) return 0;
            // Known fixed-length windows also cover older provider snapshots.
            const period = window.id.split(':')[0];
            const duration =
                window.durationMinutes ??
                (period === 'session' || period === '5-hour' || window.id === 'codex:primary'
                    ? 300
                    : period === 'daily'
                      ? 1440
                      : period === 'weekly' || window.id === 'codex:secondary'
                        ? 10080
                        : undefined);
            const remaining =
                duration && duration > 0 && window.resetsAt !== undefined
                    ? Math.max(0, Math.min(1, (window.resetsAt - now) / (duration * 60_000)))
                    : 1;
            // Keep a usage penalty even just before reset, and accelerate it above the reduction threshold.
            const base = 1 - 0.5 * (used / stop) * (0.25 + 0.75 * remaining);
            return used <= reduce ? base : base * ((stop - used) / (stop - reduce)) ** 3;
        })
    );
}
