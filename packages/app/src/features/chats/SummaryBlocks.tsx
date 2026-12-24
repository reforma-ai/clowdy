import { Button } from '@clowdy/components/Button';
import { Meter, ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Collapse } from '@clowdy/icons/14';

import { useAgents } from '../../stores';
import { compactState } from './compactState';
import { cacheReadout, contextFill } from './contextUsage';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, SummaryRow } from './SummaryRow';
import { useCompact } from './useCompact';

import type { Chat, Run } from '@clowdy/protocol';

/** Usage and its compact action, with a loading state while a reading is being replaced. */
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

    if (!fill && !awaitingReading) return null;

    const tokens = fill && `${fill.used} / ${fill.size}`;

    return (
        <SummaryGroup
            title={m.desktop_conversation_context_usage()}
            summary={
                compacts.available ? (
                    <Button
                        size="xs"
                        variant="filling"
                        color="secondary"
                        iconOnly
                        className={styles.compact}
                        aria-label={m.desktop_conversation_compact_context()}
                        tooltip={compacts.hint}
                        isDisabled={!fill || compacts.queued}
                        isPending={isPending}
                        onPress={() => void compact()}
                    >
                        <Collapse />
                    </Button>
                ) : undefined
            }
        >
            <SummaryRow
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
                            <ProgressBar className={styles.meter} aria-label={m.desktop_updating()} isIndeterminate />
                        )}
                        {compacts.queued && compacts.hint && (
                            <Text variant="xs" className={styles.note}>
                                {compacts.hint}
                            </Text>
                        )}
                    </div>
                }
            >
                {fill?.label ?? m.desktop_updating()}
            </SummaryRow>
        </SummaryGroup>
    );
}
