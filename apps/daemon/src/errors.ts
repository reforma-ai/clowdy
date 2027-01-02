import type { ErrorCode, MessageDescriptor } from '@clowdy/protocol';

/** A failure the caller caused or can act on. It carries the protocol's error code; anything else is an internal error. */
export class CommandError extends Error {
    constructor(
        readonly code: ErrorCode,
        message: string,
        readonly details?: unknown,
        readonly messageDescriptor?: MessageDescriptor
    ) {
        super(message);
        this.name = 'CommandError';
    }
}

export const invalid = (message: string, details?: unknown, descriptor?: MessageDescriptor) =>
    new CommandError('invalid', message, details, descriptor);
export const unauthorized = (message: string, details?: unknown, descriptor?: MessageDescriptor) =>
    new CommandError('unauthorized', message, details, descriptor);
export const notFound = (what: string, id: string) =>
    new CommandError('not_found', `${what} ${id} does not exist`, undefined, {
        key: 'daemon_not_found',
        values: { what, id },
    });
export const conflict = (message: string, details?: unknown, descriptor?: MessageDescriptor) =>
    new CommandError('conflict', message, details, descriptor);
export const unavailable = (message: string, details?: unknown, descriptor?: MessageDescriptor) =>
    new CommandError('unavailable', message, details, descriptor);

/** A refusal answered with HTTP 403 (`unauthorized` in the protocol error envelope, with optional structured details). */
export class ForbiddenError extends CommandError {
    constructor(message: string, details?: unknown, descriptor?: MessageDescriptor) {
        super('unauthorized', message, details, descriptor);
        this.name = 'ForbiddenError';
    }
}

export const forbidden = (message: string, details?: unknown, descriptor?: MessageDescriptor) =>
    new ForbiddenError(message, details, descriptor);

/** An upload over its size limit: `invalid` to a client, answered with HTTP 413 rather than 400. */
export class TooLargeError extends CommandError {
    constructor(message: string, details?: unknown) {
        super('invalid', message, details);
        this.name = 'TooLargeError';
    }
}

export const HTTP_STATUS: Record<ErrorCode, number> = {
    invalid: 400,
    unauthorized: 401,
    not_found: 404,
    conflict: 409,
    already_running: 409,
    unavailable: 503,
    internal: 500,
};

/** Thrown when the engine ends a run with an error event; the run fails with this message, and keeps `code` (the engine's class of the failure) when there is one. */
export class EngineFailure extends Error {
    constructor(
        message: string,
        readonly retryable = false,
        readonly code?: string,
        readonly resetsAt?: number
    ) {
        super(message);
        this.name = 'EngineFailure';
    }
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
