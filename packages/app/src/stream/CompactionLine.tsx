import { Marker, MarkerContent } from '@clowdy/components/Marker';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { STOPPED_TOOL } from '@clowdy/protocol';

import { formatTokens } from '../shared/tokens';
import styles from './CompactionLine.module.css';
import { compactionCounts } from './compaction';

import type { StreamItemBody } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

export interface CompactionLineProps {
    /** The agent's compaction call (`compact`). */
    call: ToolBody;
    /** The stream's run is going: a call that is still running is live, not left unfinished. */
    active: boolean;
}

/** What the line says once the compaction is over, including token counts when the agent reported them. */
function doneText(output: unknown): string {
    const counts = compactionCounts(output);

    return counts
        ? `Context compacted from ${formatTokens(counts.before)} to ${formatTokens(counts.after)} tokens`
        : m.desktop_conversation_context_compacted();
}

/**
 * The agent compacting its context, as one quiet line instead of a tool card (Reforma's compaction notice): a shimmer while it runs, what it saved
 * after, and a line in the danger tone when it failed, with the reason on hover. One the person stopped is not a failure and stays quiet. The agents
 * report it as a tool call, the daemon names it `compact`.
 */
export function CompactionLine({ call, active }: CompactionLineProps) {
    const live = call.state === 'running' && active;
    const stopped = call.state === 'error' && call.error === STOPPED_TOOL;
    const failed = call.state === 'error' && !stopped;

    return (
        <Marker variant="separator" className={cn(failed && styles.failed)} role="status">
            {live && (
                <MarkerContent className={styles.words} shimmer>
                    {m.desktop_compacting_context()}
                </MarkerContent>
            )}
            {call.state === 'done' && <MarkerContent className={styles.words}>{doneText(call.output)}</MarkerContent>}
            {stopped && (
                <MarkerContent className={styles.words}>{m.desktop_conversation_compaction_stopped()}</MarkerContent>
            )}
            {failed && (
                <Tooltip
                    content={call.error?.trim() || m.desktop_conversation_the_agent_could_not_compact_its_context()}
                    wrapTrigger
                >
                    <MarkerContent className={styles.words}>{m.desktop_conversation_compaction_failed()}</MarkerContent>
                </Tooltip>
            )}
            {call.state === 'running' && !active && (
                <MarkerContent className={styles.words}>
                    {m.desktop_conversation_compaction_did_not_finish()}
                </MarkerContent>
            )}
        </Marker>
    );
}
