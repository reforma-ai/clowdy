import { daemonFailureEnvelope } from '@clowdy/protocol';

import { HTTP_STATUS } from '../errors';

import type { CommandResult, ErrorCode, MessageDescriptor } from '@clowdy/protocol';

export function json(body: unknown, status = 200): Response {
    return Response.json(body, { status });
}

/** The error body every route uses; it has the shape of a failed `CommandResult`. */
export function failure(
    code: ErrorCode,
    message: string,
    details?: unknown,
    requestId?: string,
    status: number = HTTP_STATUS[code],
    messageDescriptor?: MessageDescriptor
): Response {
    return json(daemonFailureEnvelope(code, message, messageDescriptor, details, requestId), status);
}

/** What Bun itself answered to a body over its limit before the daemon set its own: status and reason, no body. */
export function bodyTooLarge(): Response {
    return new Response(null, {
        status: 413,
        statusText: 'Request Entity Too Large',
        headers: { connection: 'close' },
    });
}

export function commandResponse(result: CommandResult): Response {
    return json(result, result.ok ? 200 : HTTP_STATUS[result.error.code]);
}

/** Host and origin refusals: the caller is not who may talk to the daemon, whatever token it holds. */
export function forbidden(message: string): Response {
    return json(daemonFailureEnvelope('unauthorized', message), 403);
}

/** No token, or a wrong one: the caller must send the daemon's bearer token. */
export function unauthorized(): Response {
    return Response.json(
        daemonFailureEnvelope('unauthorized', 'A valid bearer token is required', undefined, undefined, ''),
        { status: 401, headers: { 'www-authenticate': 'Bearer' } }
    );
}
