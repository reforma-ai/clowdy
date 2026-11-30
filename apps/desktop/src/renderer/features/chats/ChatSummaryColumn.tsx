import { Scrollable } from '@clowdy/components/Scrollable';

import styles from './ChatSummaryColumn.module.css';
import { SummaryContext } from './SummaryBlocks';
import { SummaryContent } from './SummaryContent';
import { ComposerBannerVariantContext } from './summaryContext';
import {
    SUMMARY_COLUMN_GAP,
    SUMMARY_COLUMN_MIN_WIDTH,
    SUMMARY_COLUMN_WIDTH,
    SUMMARY_PREFERRED_CHAT_WIDTH,
} from './useSummaryColumn';

import type { Chat, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The summary of a chat as a column beside it (`useSummaryColumn` says when there is one): what the popover of the header's button holds, in the same rows and with the same
 * actions (`SummaryContent`), on the page's own surface under a hairline, from the top of the page to its bottom, scrolling for itself when it is longer. The header button toggles it;
 * there is no popover to shut, so a row that opens something else leaves the column as it is (`useCloseSummary`). Its git is read for as long as it is drawn.
 */
export function ChatSummaryColumn({
    chat,
    run,
    stream,
}: {
    chat: Chat;
    run: Run | undefined;
    stream: RunStream | undefined;
}) {
    return (
        <aside
            aria-label="Chat summary"
            className={styles.column}
            style={{
                width: `clamp(${SUMMARY_COLUMN_MIN_WIDTH}px, calc(100% - ${SUMMARY_PREFERRED_CHAT_WIDTH + SUMMARY_COLUMN_GAP}px), ${SUMMARY_COLUMN_WIDTH}px)`,
                marginInlineStart: SUMMARY_COLUMN_GAP,
            }}
        >
            <ComposerBannerVariantContext value="popover">
                <Scrollable className={styles.scroll} contentClass={styles.content}>
                    <SummaryContent chat={chat} run={run} stream={stream} />
                </Scrollable>
                {run?.context && run.context.size > 0 && (
                    <div className={styles.footer}>
                        <SummaryContext chat={chat} run={run} />
                    </div>
                )}
            </ComposerBannerVariantContext>
        </aside>
    );
}
