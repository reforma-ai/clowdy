import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { type KeyboardEvent, type MouseEvent, useId, useState } from 'react';

import styles from './UsageChart.module.css';
import { axisLabel, barLabel, formatMetric, metricLabel, metricValue, type UsageMetric, usageTicks } from './usageView';

import type { Ref } from 'react';
import type { UsageBar, UsageBars } from './usageView';

/** Up to so many bars each has its date on the axis; of more bars only `AXIS_LABELS` do. */
const LABELLED_BARS = 7;
const AXIS_LABELS = 5;
/** From so many bars on, one is narrower than half of its date, and the last date is aligned to the end of the plot. */
const THIN_BARS = 20;

/** What the count of a bar is made of, where it has parts worth telling. */
function partsOf(metric: UsageMetric, bar: UsageBar): { label: string; value: string }[] {
    if (metric === 'tokens')
        return [
            { label: m.desktop_usage_cached(), value: formatMetric('tokens', bar.cacheReadTokens) },
            {
                label: m.desktop_usage_not_cached(),
                value: formatMetric('tokens', Math.max(0, bar.inputTokens - bar.cacheReadTokens)),
            },
            { label: m.desktop_usage_output(), value: formatMetric('tokens', bar.outputTokens) },
        ];
    if (metric === 'pullRequests')
        return [
            { label: m.desktop_usage_by_agents(), value: formatMetric('pullRequests', bar.agentPullRequests) },
            {
                label: m.desktop_usage_manual(),
                value: formatMetric('pullRequests', Math.max(0, bar.pullRequests - bar.agentPullRequests)),
            },
        ];
    return [];
}

/**
 * One count over time as bars. The bar under the pointer, or the one the arrow keys are on, tells its date and its count. A click or Enter picks it, and a second one or Escape
 * lets it go.
 */
export function UsageChart({
    metric,
    unit,
    bars,
    label,
    picked,
    onPick,
    plotRef,
}: UsageBars & {
    plotRef?: Ref<HTMLDivElement>;
    metric: UsageMetric;
    label: string;
    /** One of `bars`. */
    picked?: UsageBar;
    onPick: (bar: UsageBar | undefined) => void;
}) {
    const [active, setActive] = useState<number>();
    const hintId = useId();
    const values = bars.map(bar => metricValue(metric, bar));
    const ticks = usageTicks(Math.max(...values), metric);
    const top = ticks.at(-1)! || 1;
    const labelStep = bars.length <= LABELLED_BARS ? 1 : Math.ceil(bars.length / AXIS_LABELS);
    // Another period may have fewer bars than the one that was pointed at.
    const shown = active === undefined ? undefined : bars[active];
    const valueText = (index: number) => formatMetric(metric, values[index]!);

    const last = bars.length - 1;
    const start = picked ? bars.indexOf(picked) : last;
    const toggle = (bar: UsageBar | undefined) => onPick(bar === picked ? undefined : bar);

    const indexAt = (event: MouseEvent<HTMLDivElement>) => {
        const { left, width } = event.currentTarget.getBoundingClientRect();
        const index = Math.floor(((event.clientX - left) / width) * bars.length);
        return Math.min(last, Math.max(0, index));
    };
    const point = (event: MouseEvent<HTMLDivElement>) => setActive(indexAt(event));

    const onKeyDown = (event: KeyboardEvent) => {
        if ((event.key === 'Enter' || event.key === ' ') && shown) {
            event.preventDefault();
            toggle(shown);
            return;
        }
        const from = active === undefined ? start : Math.min(active, last);
        const next = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        setActive(Math.min(last, Math.max(0, next)));
    };

    // In the capture phase: the listener of the dialog sits between the page and this tree, and would close it first.
    const onEscape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || !picked) return;
        event.stopPropagation();
        onPick(undefined);
    };

    return (
        <div className={styles.chart}>
            <div className={styles.scale} aria-hidden>
                {ticks.map(tick => (
                    <Text
                        key={tick}
                        variant="xs"
                        color="secondary"
                        className={styles.tick}
                        style={{ bottom: `${(tick / top) * 100}%` }}
                    >
                        {formatMetric(metric, tick)}
                    </Text>
                ))}
            </div>
            <div
                ref={plotRef}
                className={styles.plot}
                role="group"
                aria-label={label}
                aria-describedby={hintId}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys read the bars, as the pointer does
                tabIndex={0}
                onPointerMove={point}
                onPointerDown={point}
                onClick={event => toggle(bars[indexAt(event)])}
                onPointerLeave={event => {
                    // A finger that is lifted leaves too: what it pointed at stays until a tap elsewhere.
                    if (event.pointerType !== 'touch') setActive(undefined);
                }}
                onFocus={event => {
                    if (event.currentTarget.matches(':focus-visible')) setActive(start);
                }}
                onBlur={() => setActive(undefined)}
                onKeyDownCapture={onEscape}
                onKeyDown={onKeyDown}
            >
                {ticks.map(tick => (
                    <span key={tick} className={styles.line} style={{ bottom: `${(tick / top) * 100}%` }} />
                ))}
                <div className={styles.bars} data-picked={picked ? '' : undefined}>
                    {bars.map((bar, index) => (
                        <span
                            key={bar.from}
                            className={styles.band}
                            data-active={bar === shown || undefined}
                            data-picked={bar === picked || undefined}
                        >
                            <span
                                className={styles.bar}
                                data-empty={values[index] === 0 || undefined}
                                style={{ height: `${(values[index]! / top) * 100}%` }}
                            />
                        </span>
                    ))}
                </div>
                {shown && (
                    <div
                        className={styles.tooltip}
                        style={
                            active! < bars.length / 2
                                ? { insetInlineStart: `${((active! + 1) / bars.length) * 100}%` }
                                : { insetInlineEnd: `${(1 - active! / bars.length) * 100}%` }
                        }
                    >
                        <Text variant="xs" color="secondary">
                            {barLabel(shown, unit)}
                        </Text>
                        <Text weight="medium">{valueText(active!)}</Text>
                        {partsOf(metric, shown).map(part => (
                            <span key={part.label} className={styles.part}>
                                <Text variant="xs" color="secondary">
                                    {part.label}
                                </Text>
                                <Text variant="xs">{part.value}</Text>
                            </span>
                        ))}
                    </div>
                )}
            </div>
            <div className={styles.axis} aria-hidden>
                {bars.map((bar, index) => (
                    <span
                        key={bar.from}
                        className={styles.axisBand}
                        data-end={(bars.length >= THIN_BARS && index === bars.length - 1) || undefined}
                    >
                        {(bars.length - 1 - index) % labelStep === 0 && (
                            <Text variant="xs" color="secondary" className={styles.axisLabel}>
                                {axisLabel(bar, { unit, bars })}
                            </Text>
                        )}
                    </span>
                ))}
            </div>
            <span id={hintId} className={styles.hidden}>
                {m.desktop_usage_chart_hint()}
            </span>
            <span className={styles.hidden} aria-live="polite">
                {shown && `${barLabel(shown, unit)}: ${valueText(active!)}`}
            </span>
            <table className={styles.hidden}>
                <caption>{label}</caption>
                <thead>
                    <tr>
                        <th scope="col">{m.desktop_usage_date()}</th>
                        <th scope="col">{metricLabel(metric)}</th>
                    </tr>
                </thead>
                <tbody>
                    {bars.map((bar, index) => (
                        <tr key={bar.from} aria-current={bar === picked || undefined}>
                            <th scope="row">{barLabel(bar, unit)}</th>
                            <td>{valueText(index)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}
