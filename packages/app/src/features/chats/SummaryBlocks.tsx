import { Button } from '@clowdy/components/Button';
import { Meter, ProgressBar } from '@clowdy/components/ProgressBar';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Oclock } from '@clowdy/icons/14';

import { formatDuration, formatMessageTime, StatusDot } from '../../shared';
import { useNow } from '../../shared/useNow';
import { useAgents } from '../../stores';
import { formatAgo } from '../tasks/taskView';
import { compactState } from './compactState';
import { cacheReadout, contextFill, MIN_SUMMARIZE_TOKENS } from './contextUsage';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, SummaryRow } from './SummaryRow';
import { useCompact } from './useCompact';

import type { Chat, ChatRunTiming, Run } from '@clowdy/protocol';

function RunTimingView({
    text,
    label,
    tooltip,
    running,
}: {
    text: string;
    label: string;
    tooltip: string;
    running: boolean;
}) {
    return (
        <Tooltip content={tooltip} nonInteractiveTrigger>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The time has a keyboard-accessible tooltip. */}
            <span className={styles.timing} tabIndex={0} aria-label={label} data-running={running || undefined}>
                <span className={styles.timingText}>{text}</span>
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

/** How long the current run has been going. */
function LiveRunBadge({ startedAt }: { startedAt: number }) {
    const duration = formatDuration(Math.max(0, useNow(1000) - startedAt));

    return (
        <RunTimingView
            text={duration}
            label={m.desktop_run_current_duration({ duration })}
            tooltip={m.desktop_run_running_since({ time: formatMessageTime(startedAt) })}
            running
        />
    );
}

/** How long ago the last run ended, which tells how stale its context is. The tooltip has how long it took. */
function EndedRunBadge({ startedAt, endedAt }: { startedAt: number; endedAt: number }) {
    const when = formatAgo(endedAt, useNow());

    return (
        <RunTimingView
            text={when}
            label={m.desktop_run_last_ago({ when })}
            tooltip={m.desktop_run_ran_for_from_to({
                duration: formatDuration(Math.max(1000, endedAt - startedAt)),
                start: formatMessageTime(startedAt),
                end: formatMessageTime(endedAt),
            })}
            running={false}
        />
    );
}

function RunTimingBadge({ timing: { startedAt, endedAt } }: { timing: ChatRunTiming }) {
    return endedAt === undefined ? (
        <LiveRunBadge startedAt={startedAt} />
    ) : (
        <EndedRunBadge startedAt={startedAt} endedAt={endedAt} />
    );
}

/** Usage, run timing, and inline summarize action, with a loading state until a reading is available. */
export function SummaryContext({ chat, run }: { chat: Chat; run: Run | undefined }) {
    const { agents } = useAgents();
    const context = run?.context;
    const fill = context && context.size > 0 ? contextFill(context) : undefined;
    const cache = cacheReadout(run?.usage);
    const compacts = compactState(chat, run, agents);
    const { compact, isPending } = useCompact(chat.id);
    const timing = chat.runTiming;
    const showSummarize = fill && context && context.used >= MIN_SUMMARIZE_TOKENS && compacts.available;
    const tokens = fill && `${fill.used} / ${fill.size}`;

    return (
        <div className={styles.contextGroup}>
            <SummaryGroup
                title={m.desktop_conversation_context_usage()}
                summary={timing ? <RunTimingBadge timing={timing} /> : undefined}
            >
                <div className={styles.contextRow}>
                    <SummaryRow
                        inlineAction={
                            showSummarize ? (
                                <Button
                                    variant="inline"
                                    color="secondary"
                                    className={styles.compact}
                                    aria-label={m.desktop_conversation_compact_context()}
                                    disabledReason={compacts.disabledReason}
                                    isDisabled={compacts.queued}
                                    isPending={isPending}
                                    onPress={() => void compact()}
                                >
                                    {m.desktop_conversation_summarize()}
                                </Button>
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
