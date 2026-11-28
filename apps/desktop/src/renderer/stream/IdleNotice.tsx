import { Marker, MarkerContent } from '@clowdy/components/Marker';

import { describeElapsed } from '../shared/time';
import { useNow } from '../shared/useNow';
import styles from './IdleNotice.module.css';

/** How long a chat rests before its agent's cached prompt is likely gone: the providers keep it for minutes, not hours. */
export const IDLE_NOTICE_AFTER = 30 * 60_000;

export interface IdleNoticeProps {
    /** When the chat last did anything (the `at` of its last item). */
    since: number;
}

/**
 * The line at the end of a chat that has rested for longer than `IDLE_NOTICE_AFTER`: `Idle for 2 hours, so the prompt cache has probably expired`. It is a plain
 * line of the stream, not a warning, and says on hover what it costs (a `title`, as a note's time is). It counts on its own clock, so only this line draws again while the page stays open.
 */
export function IdleNotice({ since }: IdleNoticeProps) {
    const idle = useNow(60_000) - since;

    if (idle < IDLE_NOTICE_AFTER) return null;

    return (
        <Marker
            variant="separator"
            data-slot="idle-notice"
            title="The next message may take longer and count more toward your usage limit, since the agent reads the whole conversation again"
        >
            <MarkerContent className={styles.words}>
                {`Idle for ${describeElapsed(idle)}, so the prompt cache has probably expired`}
            </MarkerContent>
        </Marker>
    );
}
