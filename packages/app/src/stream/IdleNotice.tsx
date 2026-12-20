import { Marker, MarkerContent } from '@clowdy/components/Marker';
import { Tooltip } from '@clowdy/components/Tooltip';

import { formatRemaining } from '../shared/time';
import { useNow } from '../shared/useNow';
import styles from './IdleNotice.module.css';

/** What the line costs is for whoever lingers on it, not for a pointer on its way past: the tooltip waits this long. */
const EXPLAIN_AFTER = 2000;

export interface IdleNoticeProps {
    /** When the chat last did anything (the `at` of its last item). */
    since: number;
    /** How long a chat may rest before its agent's provider drops the cached prompt, in milliseconds (`AgentInfo.promptCacheTtlMs`). */
    after: number;
}

/**
 * The line at the end of a chat that has rested for longer than the agent's cache lives (`after`): `Prompt cache likely expired (idle 2h 5m)`. It is a plain
 * line of the stream, not a warning, and says what it costs in a tooltip that waits two seconds. The time is written as `formatRemaining` writes a duration (`28m`, `4h 48m`, `6d`). It counts on its own clock, so only this line draws again while the page stays open.
 */
export function IdleNotice({ since, after }: IdleNoticeProps) {
    const idle = useNow(60_000) - since;

    if (idle < after) return null;

    return (
        <Marker variant="separator" data-slot="idle-notice">
            <Tooltip
                content="The next message may take longer and count more toward your usage limit, since the agent reads the whole conversation again"
                delay={EXPLAIN_AFTER}
                wrapTrigger
            >
                <MarkerContent className={styles.words}>
                    {`Prompt cache likely expired (idle ${formatRemaining(idle)})`}
                </MarkerContent>
            </Tooltip>
        </Marker>
    );
}
