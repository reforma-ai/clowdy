import { Button } from '@clowdy/components/Button';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Refresh } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';

import { formatRemaining } from '../../../shared';
import { i18nDaemon } from '../../../shared/i18nDaemon';
import { InlineCode } from './InlineCode';
import { usageTone, windowPercent } from './providerView';
import styles from './UsageRows.module.css';

import type { AgentUsage, AgentUsageWindow } from '@clowdy/protocol';

/** Older daemons and fixtures send only English labels for their built-in quota windows. */
const LEGACY_USAGE_LABELS: Readonly<Record<string, string>> = {
    Session: 'daemon_6959b4159575',
    Week: 'daemon_e78041ab51a8',
    Day: 'daemon_usage_day',
    Month: 'daemon_usage_month',
    'Plan usage': 'daemon_usage_plan',
    'On-demand': 'daemon_usage_on_demand',
    'Pay as you go': 'daemon_usage_pay_as_you_go',
};

/** `Resets in 11m`, or `Resets now` for a window whose time has come (`formatRemaining` says `now` for under a minute). */
function resetText(window: AgentUsageWindow, now: number): string | undefined {
    if (window.resetsAt === undefined) return undefined;

    const remaining = window.resetsAt - now;
    return remaining < 60000 ? m.desktop_reset_now() : m.desktop_reset_in({ remaining: formatRemaining(remaining) });
}

/**
 * One window: its label with how much is used, when it resets at the far end, and the bar under them. The bar turns warning at 80% and
 * danger at 90% (`usageTone`).
 */
function UsageRow({ window, now }: { window: AgentUsageWindow; now: number }) {
    const percent = windowPercent(window);
    const formattedPercent = new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(
        percent / 100
    );
    const legacyKey =
        window.kind !== 'scoped' && Object.hasOwn(LEGACY_USAGE_LABELS, window.label)
            ? LEGACY_USAGE_LABELS[window.label]
            : undefined;
    const label = i18nDaemon(window.label, window.labelMessage ?? (legacyKey ? { key: legacyKey } : undefined));
    const tone = usageTone(percent);
    const reset = resetText(window, now);

    return (
        <li className={styles.row}>
            <div className={styles.details}>
                <Text variant="sm" weight="medium" truncate className={styles.label} title={label}>
                    {label}
                </Text>
                <Text variant="sm" color="secondary" className={styles.figure}>
                    {m.desktop_percent_used({ percent: formattedPercent })}
                </Text>
                {reset && (
                    <Text
                        variant="sm"
                        color="secondary"
                        className={cn(styles.figure, styles.reset)}
                        title={m.desktop_window_reset()}
                    >
                        {reset}
                    </Text>
                )}
            </div>
            {/* A progressbar, as before: the header's popover and its tests read these bars by that role. */}
            <ProgressBar
                aria-label={m.desktop_usage_label({ name: label })}
                value={percent}
                valueLabel={formattedPercent}
                tone={tone === 'normal' ? 'primary' : tone}
            />
        </li>
    );
}

export interface RefreshUsageButtonProps {
    /** A read is on its way. */
    isRefreshing: boolean;
    onRefresh: () => void;
    /** `xs` (the default) at the end of a line of text, `sm` beside other `sm` buttons. */
    size?: 'xs' | 'sm';
    className?: string;
}

/** The button that reads the usage again: an icon that gets a fill under the pointer, and turns while a read is on its way. */
export function RefreshUsageButton({ isRefreshing, onRefresh, size = 'xs', className }: RefreshUsageButtonProps) {
    return (
        <Button
            variant="filling"
            color="secondary"
            size={size}
            iconOnly
            aria-label={m.desktop_settings_copy_refresh_usage()}
            tooltip={m.desktop_settings_copy_refresh_usage()}
            isPending={isRefreshing}
            spinnerPlacement="none"
            className={className}
            onPress={onRefresh}
        >
            <Refresh className={isRefreshing ? styles.spin : undefined} />
        </Button>
    );
}

/**
 * Says why there is nothing to show: the daemon's own words when it has some. Nothing when the usage is fine, and
 * nothing when a failed read still has the last measurement: that measurement stays, and the miss is not shown over it.
 */
function UsageNote({ usage }: { usage: AgentUsage }) {
    const { state, windows, detail } = usage;

    if (state === 'error' && windows.length > 0) return null;

    if (state !== 'ok' && detail) {
        return (
            <Text variant="sm" color={state === 'error' ? 'danger' : 'secondary'}>
                <InlineCode text={i18nDaemon(detail, usage.detailMessage)} />
            </Text>
        );
    }

    if (state === 'error')
        return (
            <Text variant="sm" color="danger">
                {m.desktop_settings_provider_usage_failed()}
            </Text>
        );

    // The daemon sends no windows and no words of its own when nobody is signed in.
    return windows.length === 0 ? (
        <Text variant="sm" color="secondary">
            {m.desktop_settings_provider_usage_sign_in()}
        </Text>
    ) : null;
}

export interface UsageReadingProps {
    usage: AgentUsage;
    /** The time the resets are counted from; the caller's ticking clock, so every row of a screen agrees. */
    now: number;
}

/**
 * What a provider's usage says, shared by the Providers page and the window header's popover: a bar per window, in the order the daemon lists them (the nearest first; the last
 * measurement, at full strength, when the newest read failed) and, under them, the daemon's own words when there is nothing left to show.
 */
export function UsageReading({ usage, now }: UsageReadingProps) {
    return (
        <>
            {usage.windows.length > 0 && (
                <ul className={styles.rows}>
                    {usage.windows.map(window => (
                        <UsageRow key={window.id} window={window} now={now} />
                    ))}
                </ul>
            )}
            <UsageNote usage={usage} />
        </>
    );
}
