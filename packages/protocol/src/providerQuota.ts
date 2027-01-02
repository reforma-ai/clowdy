import type { AgentInfo, AgentUsageWindow } from './agents';

/** Older daemons named scoped windows with a colon. The main Codex windows start with the provider id. */
export function isScopedUsageWindow(agentId: string, window: AgentUsageWindow): boolean {
    return window.kind ? window.kind === 'scoped' : window.id.includes(':') && !window.id.startsWith(`${agentId}:`);
}

/**
 * Availability from the tightest applicable quota, between zero and one. Undefined when there is no current
 * quota reading for the model. Shared windows apply to every model. Scoped windows apply to matching models.
 */
export function providerQuotaWeight(
    { id, usage }: Pick<AgentInfo, 'id' | 'usage'>,
    model: string | undefined,
    reduce = 80,
    stop = 100,
    now = Date.now()
): number | undefined {
    const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const name = model ? normalize(model) : undefined;
    const matches = (scope: string) => name !== undefined && `-${name}-`.includes(`-${scope}-`);
    const reading = usage?.state === 'ok' ? usage.windows : [];
    // The badge group on legacy Antigravity snapshots has no family name in its id. The scoped group identifies it.
    const legacyMainFamily =
        id !== 'antigravity'
            ? undefined
            : reading.some(window => window.id.endsWith(':gemini-models'))
              ? ['claude', 'gpt']
              : reading.some(window => window.id.endsWith(':claude-and-gpt-models'))
                ? ['gemini']
                : undefined;
    const windows = reading.filter(window => {
        if (window.resetsAt !== undefined && window.resetsAt <= now) return false;
        if (window.kind === 'spend') return false;
        if (window.modelFamilies?.length) return window.modelFamilies.some(family => matches(normalize(family)));
        if (!isScopedUsageWindow(id, window)) return !legacyMainFamily || legacyMainFamily.some(matches);
        if (legacyMainFamily && window.id.endsWith(':claude-and-gpt-models'))
            return matches('claude') || matches('gpt');
        const scopes = [...window.id.split(':'), window.label]
            .map(scope => normalize(scope).replace(/-models$/, ''))
            .filter(scope => scope && !['weekly', 'week', 'session', 'primary', 'secondary'].includes(scope));
        return scopes.some(matches);
    });
    if (windows.length === 0) return undefined;

    return Math.min(
        1,
        ...windows.map(window => {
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
