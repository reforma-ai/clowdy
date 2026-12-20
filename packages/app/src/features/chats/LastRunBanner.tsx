import { isBusyRunStatus } from '@clowdy/protocol';

import { LastRunPlate } from './LastRunPlate';

import type { Chat, Run, StreamItem } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The stream's items for the last run plate, read only while the run rests, which is the only time the plate can be drawn: a run that works streams, and reading
 * the items then would draw the reader on every chunk. Nothing while the stream is not loaded.
 */
export function restingItems(run: Run | undefined, stream: RunStream | undefined): readonly StreamItem[] | undefined {
    const atRest = run === undefined || !isBusyRunStatus(run.status);

    return atRest && stream?.status === 'ready' ? stream.items : undefined;
}

/** The changes plate of the chat's last run, wherever the chat draws it: over the message box or in the summary. */
export function LastRunBanner({
    chat,
    run,
    stream,
}: {
    chat: Chat;
    run: Run | undefined;
    stream: RunStream | undefined;
}) {
    return <LastRunPlate chat={chat} run={run} items={restingItems(run, stream)} />;
}
