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
        public readonly messageDescriptor?: MessageDescriptor
    ) {
        super(detail ?? code);
    }
}
