import type { MessageDescriptor } from '@clowdy/protocol';

export type BackendErrorCode =
    | 'unauthorized'
    | 'forbidden'
    | 'invalid'
    | 'not_found'
    | 'conflict'
    | 'rate_limited'
    | 'too_large';

export class BackendError extends Error {
    constructor(
        public readonly code: BackendErrorCode,
        /** Safe to show to the caller; never contains credentials. */
        public readonly detail?: string,
        public readonly messageDescriptor?: MessageDescriptor,
        /** More fields of the answer, for a caller that acts on the reason. As safe to show as `detail`. */
        public readonly fields?: Readonly<Record<string, unknown>>
    ) {
        super(detail ?? code);
    }
}

/** The tunnel is full, or this caller already asks a device as much as it may. The request never left. */
export class TooManyTunnelRequests extends BackendError {
    constructor() {
        super('conflict', 'Too many tunnel requests');
    }
}
