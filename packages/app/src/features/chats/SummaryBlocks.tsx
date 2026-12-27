import { Button } from '@clowdy/components/Button';
import { Meter, ProgressBar } from '@clowdy/components/ProgressBar';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Collapse, Oclock } from '@clowdy/icons/14';

import { formatDuration, formatMessageTime, StatusDot } from '../../shared';
import { useNow } from '../../shared/useNow';
import { useAgents } from '../../stores';
import { compactState } from './compactState';
import { cacheReadout, contextFill } from './contextUsage';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, SummaryRow } from './SummaryRow';
import { useCompact } from './useCompact';

import type { Chat, ChatRunTiming, Run } from '@clowdy/protocol';

function RunDurationView({ timing, now, running }: { timing: ChatRunTiming; now?: number; running: boolean }) {
    const duration = running
        ? formatDuration(Math.max(0, (now ?? Date.now()) - timing.startedAt))
        : formatDuration(Math.max(1000, timing.endedAt! - timing.startedAt));
    const tooltip = running
        ? m.desktop_run_running_since({ time: formatMessageTime(timing.startedAt) })
        : m.desktop_run_ran_from_to({
              start: formatMessageTime(timing.startedAt),
              end: formatMessageTime(timing.endedAt!),
          });
    const label = running ? m.desktop_run_current_duration({ duration }) : m.desktop_run_last_duration({ duration });

    return (
        <Tooltip content={tooltip} nonInteractiveTrigger>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The duration has a keyboard-accessible tooltip. */}
            <span className={styles.timing} tabIndex={0} aria-label={label} data-running={running || undefined}>
                <span className={styles.timingText}>{duration}</span>
                <span className={styles.timingMark} aria-hidden>
                    {running ? (
                        <StatusDot className={styles.timingDot} size="sm" status="running" tone="success" />
                    ) : (
                        <Oclock className={styles.timingIcon} width={12} height={12} />
                    )}
                </span>
            </span>
        </Tooltip>
    );
}

function LiveRunDurationBadge({ timing }: { timing: ChatRunTiming }) {
    const now = useNow(1000);

    return <RunDurationView timing={timing} now={now} running />;
}

function RunDurationBadge({ timing }: { timing: ChatRunTiming }) {
    return timing.endedAt === undefined ? (
        <LiveRunDurationBadge timing={timing} />
    ) : (
        <RunDurationView timing={timing} running={false} />
    );
}

/** Usage, run duration, and hover-revealed compact action, with a loading state while a reading is being replaced. */
export function SummaryContext({
    chat,
    run,
    awaitingReading = false,
}: {
    chat: Chat;
    run: Run | undefined;
    awaitingReading?: boolean;
}) {
    const { agents } = useAgents();
    const fill = run?.context && run.context.size > 0 ? contextFill(run.context) : undefined;
    const cache = cacheReadout(run?.usage);
    const compacts = compactState(chat, run, agents);
    const { compact, isPending } = useCompact(chat.id);
    const timing = chat.runTiming;

    if (!fill && !awaitingReading && !timing) return null;

    if (!fill && !awaitingReading && timing) {
        return (
            <div className={styles.contextGroup}>
                <SummaryGroup
                    title={timing.endedAt === undefined ? m.desktop_run_current() : m.desktop_run_last()}
                    summary={<RunDurationBadge timing={timing} />}
                >
                    {null}
                </SummaryGroup>
            </div>
        );
    }

    const tokens = fill && `${fill.used} / ${fill.size}`;

    return (
        <div className={styles.contextGroup}>
            <SummaryGroup
                title={m.desktop_conversation_context_usage()}
                summary={timing ? <RunDurationBadge timing={timing} /> : undefined}
            >
                <div className={styles.contextRow}>
                    <SummaryRow
                        inlineAction={
                            compacts.available ? (
                                <span className={styles.compact}>
                                    <Button
                                        size="xs"
                                        variant="filling"
                                        color="secondary"
                                        iconOnly
                                        aria-label={m.desktop_conversation_compact_context()}
                                        tooltip={m.desktop_conversation_summarize()}
                                        disabledReason={compacts.disabledReason}
                                        isDisabled={!fill || compacts.queued}
                                        isPending={isPending}
                                        onPress={() => void compact()}
                                    >
                                        <Collapse />
                                    </Button>
                                </span>
                            ) : undefined
                        }
                        detail={
                            tokens && cache ? (
                                <Tooltip
                                    content={`${m.desktop_conversation_cache_hit_rate()}: ${cache.label}`}
                                    nonInteractiveTrigger
                                >
                                    {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The count has a keyboard-accessible tooltip. */}
                                    <span tabIndex={0}>{tokens}</span>
                                </Tooltip>
                            ) : (
                                tokens
                            )
                        }
                        footer={
                            <div className={styles.context}>
                                {fill ? (
                                    <Meter
                                        className={styles.meter}
                                        aria-label={m.desktop_conversation_context_used()}
                                        value={fill.percent}
                                        valueLabel={fill.label}
                                        tone={fill.tone === 'normal' ? 'primary' : fill.tone}
                                    />
                                ) : (
                                    <ProgressBar
                                        className={styles.meter}
                                        aria-label={m.desktop_updating()}
                                        isIndeterminate
                                    />
                                )}
                            </div>
                        }
                    >
                        {fill?.label ?? m.desktop_updating()}
                    </SummaryRow>
                </div>
            </SummaryGroup>
        </div>
    );
}
