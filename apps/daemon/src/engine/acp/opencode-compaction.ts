import { isRecord } from './mapper-core';

import type { Json } from './mapper-core';

/**
 * How OpenCode 2 reports a compaction to a client that did not say it can show one (`clientCapabilities.session.compaction`, which Clowdy does not send): a
 * `session_info_update` whose `_meta["opencode/compaction"]` holds `{ status, messageId, reason, error? }`. `status` is `started`, `completed` or `failed`;
 * `reason` is `manual` (the `/compact` command), `auto` or `overflow`. A failure may come with no `started` before it.
 */
export const OPENCODE_COMPACTION_META = 'opencode/compaction';

export interface CompactionMarker {
    status: 'started' | 'completed' | 'failed';
    reason?: string;
    messageId?: string;
    error?: { type?: string; message?: string };
    /** The compaction was stopped, not refused: OpenCode ends it with one of these when the turn is cancelled. */
    stopped: boolean;
}

/** The error types of a compaction that was stopped on purpose. */
const STOPPED_TYPES = new Set(['aborted', 'compaction.interrupted']);

const textOf = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

/** The compaction marker of a `session_info_update`'s `_meta`, or `undefined` when it carries none (a title alone, say). */
export function compactionMarkerOf(meta: Json | null | undefined): CompactionMarker | undefined {
    const marker = meta?.[OPENCODE_COMPACTION_META];

    if (
        !isRecord(marker) ||
        (marker.status !== 'started' && marker.status !== 'completed' && marker.status !== 'failed')
    ) {
        return undefined;
    }

    const error = isRecord(marker.error)
        ? { type: textOf(marker.error.type), message: textOf(marker.error.message) }
        : undefined;

    return {
        status: marker.status,
        reason: textOf(marker.reason),
        messageId: textOf(marker.messageId),
        ...(error && { error }),
        stopped: marker.status === 'failed' && error?.type !== undefined && STOPPED_TYPES.has(error.type),
    };
}

/**
 * What the person reads when the compaction they asked for (`/compact`) failed. OpenCode's own words for the cause, and for the one cause a person can
 * act on (the model's summary does not follow the template OpenCode asks for) what that means.
 */
export function compactionFailureMessage(marker: CompactionMarker): string {
    const cause = marker.error?.message ?? 'OpenCode gave no reason';
    const template = /required template/i.test(cause)
        ? ' The model has to write its summary in the format OpenCode asks for, and this one did not.'
        : '';

    return template
        ? `OpenCode could not compact the conversation: ${cause}.${template}`
        : `OpenCode could not compact the conversation: ${cause}`;
}
