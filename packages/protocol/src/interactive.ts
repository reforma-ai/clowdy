import { z } from 'zod';

/**
 * The interactive socket: one authenticated WebSocket per client and target that carries correlated JSON requests, their cancellation and the
 * change feed, in place of a separate HTTP request for each. A client may open more than one (an interactive socket and an event socket, say);
 * each is a session of its own with the limits below.
 *
 * Opening. `GET INTERACTIVE_SOCKET_PATH` as a WebSocket upgrade, offering `INTERACTIVE_SUBPROTOCOL` and the bearer as `terminalTokenProtocol(token)`
 * (a browser cannot set headers; a client that can may send `Authorization: Bearer` instead). The query may carry `protocol=<PROTOCOL_VERSION>`:
 * another major is refused before the upgrade. A refusal is an ordinary HTTP answer with the error body of every route (401 for the bearer,
 * 403 for the host or origin, 400 for a subprotocol or protocol mismatch, 503 when the target has no room for another socket), so an incompatible
 * peer, a wrong credential and an overloaded target stay distinct. After the upgrade the server sends `ready` first.
 *
 * Requests. A `request` names a route the target admits on the socket (its HTTP method, path and query, and a JSON body); the answer is one
 * `response` with the route's own status and JSON body, exactly what the same request over HTTP would have answered, or one `error` when the
 * transport could not give that answer. Every request ends with exactly one of the two, correlated by `id`. Routes that stream, upload or download
 * stay on HTTP and are refused with `unsupported_route`.
 *
 * Admission. Before the final answer, `request-state` reports `queued` after admission and `started` immediately before dispatch.
 * Neither acknowledges a successful mutation. Socket liveness probes and request deadlines still apply during execution
 *
 * Outcomes. An `error` says whether the route ran (`outcome`): `not_started` (the server never invoked it, so sending it again is safe),
 * `unknown` (it may have run, so a mutation is reconciled by reading the authoritative state, never replayed blindly) or `completed` (it ran
 * to the end, but its answer could not be delivered). A socket that closes leaves every request without an answer `unknown`, except one the
 * client never handed to the socket. Durable commands keep their own `requestId` deduplication, which is what makes a retry of
 * `POST /v1/commands` safe; the socket adds no replay of its own.
 *
 * Events. A `subscribe` follows the target's change feed from a cursor, as `GET /v1/events?cursor=` does: `subscribed` names where it starts,
 * then `event` frames come in cursor order. When the feed cannot go on from a cursor (ahead of the log, or older than what it keeps), the
 * subscription ends with `resync` and the client takes a new snapshot. The server sends events only as fast as the client reads them; it never
 * skips one.
 */

/** The version of the envelopes; a change that an older peer would misread raises it, and the subprotocol with it. */
export const INTERACTIVE_VERSION = 1;
export const INTERACTIVE_SUBPROTOCOL = `clowdy.interactive.v${INTERACTIVE_VERSION}`;
/** The daemon's socket. A backend that serves the same contract names its own path. */
export const INTERACTIVE_SOCKET_PATH = '/v1/interactive';

/** The most bytes of one frame from the client. A request with a larger body goes over HTTP. */
export const MAX_INTERACTIVE_REQUEST_BYTES = 1024 * 1024;
/** The most bytes of one route answer the server sends on the socket; a larger one is `response_too_large`, and a read can be repeated over HTTP. */
export const MAX_INTERACTIVE_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Requests one session holds at once, running or waiting; one more is `overloaded`. */
export const MAX_INTERACTIVE_PENDING = 64;
/** Routes one session runs at once on the `control` and `interactive` lanes together. */
export const MAX_INTERACTIVE_FOREGROUND = 8;
/** Routes one session runs at once on the `background` lane. It has its own permits, so background work neither waits for nor holds up foreground work. */
export const MAX_INTERACTIVE_BACKGROUND = 4;
/** Slow reads (`isSlowRead`) one session runs at once on the `background` lane, beside `MAX_INTERACTIVE_BACKGROUND`: a cheap read never waits for one. */
export const MAX_INTERACTIVE_SLOW = 4;
/** Subscriptions one session holds at once. */
export const MAX_INTERACTIVE_SUBSCRIPTIONS = 4;
/** How long a request may take from its arrival when it names no `timeoutMs`, and the most it may name. */
export const DEFAULT_INTERACTIVE_TIMEOUT_MS = 30_000;
export const MAX_INTERACTIVE_TIMEOUT_MS = 300_000;
/** Bytes the server lets wait in the socket's send buffer before it starts no new route and sends no more events; it goes on as the client reads. */
export const INTERACTIVE_HIGH_WATER_BYTES = 1024 * 1024;
/**
 * Bytes waiting in the send buffer at which the server gives up on a client that does not read, and closes with `INTERACTIVE_CLOSE.slowConsumer`.
 * Below Bun's own 16 MiB backpressure limit, past which it silently drops frames; a session closes rather than lose one.
 */
export const MAX_INTERACTIVE_BUFFERED_BYTES = 12 * 1024 * 1024;

/**
 * The scheduling class of a request. It decides only the order and the permits a request waits for, never what it may do: `control` (commands,
 * health) starts before `interactive` (what the person waits for), both share the foreground permits; `background` (prefetch, metadata) has
 * its own. A target may refuse a lane for a route it does not run there.
 */
export const INTERACTIVE_LANES = ['control', 'interactive', 'background'] as const;
export type InteractiveLane = (typeof INTERACTIVE_LANES)[number];

const SLOW_READ =
    /^\/v1\/(?:projects\/[^/]+\/(?:worktrees|worktree-removal-options|chats\/[^/]+\/pull-requests|git(?:\/(?:pull-requests?|github-access))?)|github(?:\/app)?|gitlab|tools|git\/(?:github|gitlab)\/account|skills\/briefback\/update)$/;
const MODELS_READ = /^\/v1\/agents\/[^/]+\/models$/;

/**
 * The daemon's reads that take seconds: git over every worktree of a project, GitHub, GitLab and their tools, and a models read that starts the
 * agent (`probe=1`). On the `background` lane the daemon runs them on permits of their own, and the client keeps them from filling the session's
 * `maxPending`. The route alone decides, so neither side sends anything about it.
 */
export function isSlowRead(method: string, pathname: string, search = ''): boolean {
    if (method !== 'GET') return false;
    return SLOW_READ.test(pathname) || (MODELS_READ.test(pathname) && new URLSearchParams(search).get('probe') === '1');
}

export const INTERACTIVE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type InteractiveMethod = (typeof INTERACTIVE_METHODS)[number];

/** Close codes the server uses; the client reconnects after any of them but `unsupported` and `policy`, which a reconnect would repeat. */
export const INTERACTIVE_CLOSE = {
    /** The target shuts down or replaces the socket. */
    goingAway: 1001,
    /** A frame that is not a JSON envelope, or binary. */
    policy: 1008,
    /** A frame over `MAX_INTERACTIVE_REQUEST_BYTES`. */
    tooLarge: 1009,
    /** The send buffer passed `MAX_INTERACTIVE_BUFFERED_BYTES`. */
    slowConsumer: 1013,
    /** The credential of the socket is no longer valid. */
    revoked: 4401,
    /** An envelope of another version. */
    unsupported: 4400,
} as const;

/** Correlates a request and its answer, or a subscription and its frames. Unique among the session's open requests and subscriptions. */
const frameId = z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_.:-]+$/);

const version = z.literal(INTERACTIVE_VERSION);

export const interactiveRequestSchema = z.strictObject({
    v: version,
    type: z.literal('request'),
    id: frameId,
    lane: z.enum(INTERACTIVE_LANES),
    method: z.enum(INTERACTIVE_METHODS),
    /** The route's path and query, as over HTTP (`/v1/runs/run_1/items?history=page`); never a scheme, host or fragment. */
    path: z.string().min(4).max(4096).startsWith('/v1/'),
    /** The JSON body; absent for a route that reads none. */
    body: z.unknown().optional(),
    /** How long the server works on it from its arrival, waiting included; past it the request ends with `timeout`. */
    timeoutMs: z.number().int().positive().max(MAX_INTERACTIVE_TIMEOUT_MS).optional(),
});

/** Asks to stop an open request: one that waits ends `not_started`, one that runs is told through its signal and ends `unknown`. An unknown id is ignored, since its answer may already be on the way. */
export const interactiveCancelSchema = z.strictObject({ v: version, type: z.literal('cancel'), id: frameId });

export const interactiveSubscribeSchema = z.strictObject({
    v: version,
    type: z.literal('subscribe'),
    id: frameId,
    /** The last cursor the client applied; absent follows from the newest event (live only). */
    cursor: z.number().int().nonnegative().optional(),
    projectId: z.string().min(1).max(200).optional(),
    /** After a long gap, leave out the `stream.item` events in it (`subscribed.itemsSkipped`). Only for a server that says `canSkipItems`: an older one refuses the frame. */
    skipItems: z.literal(true).optional(),
});

export const interactiveUnsubscribeSchema = z.strictObject({ v: version, type: z.literal('unsubscribe'), id: frameId });

export const interactiveClientFrameSchema = z.discriminatedUnion('type', [
    interactiveRequestSchema,
    interactiveCancelSchema,
    interactiveSubscribeSchema,
    interactiveUnsubscribeSchema,
]);

export type InteractiveRequest = z.infer<typeof interactiveRequestSchema>;
export type InteractiveSubscribe = z.infer<typeof interactiveSubscribeSchema>;

export interface InteractiveLimits {
    maxRequestBytes: number;
    maxResponseBytes: number;
    maxPending: number;
    maxForeground: number;
    maxBackground: number;
    /** Permits of the slow reads. Absent from a target that runs them on `maxBackground`, as every daemon before them did. */
    maxSlow?: number;
    maxSubscriptions: number;
    defaultTimeoutMs: number;
    maxTimeoutMs: number;
}

export const INTERACTIVE_LIMITS: InteractiveLimits = {
    maxRequestBytes: MAX_INTERACTIVE_REQUEST_BYTES,
    maxResponseBytes: MAX_INTERACTIVE_RESPONSE_BYTES,
    maxPending: MAX_INTERACTIVE_PENDING,
    maxForeground: MAX_INTERACTIVE_FOREGROUND,
    maxBackground: MAX_INTERACTIVE_BACKGROUND,
    maxSubscriptions: MAX_INTERACTIVE_SUBSCRIPTIONS,
    defaultTimeoutMs: DEFAULT_INTERACTIVE_TIMEOUT_MS,
    maxTimeoutMs: MAX_INTERACTIVE_TIMEOUT_MS,
};

/** The first frame of every session. `protocol` is the target's HTTP contract major (`PROTOCOL_VERSION` for the daemon). */
export interface InteractiveReady {
    v: typeof INTERACTIVE_VERSION;
    type: 'ready';
    session: string;
    protocol: number;
    limits: InteractiveLimits;
    /** The server takes `skipItems` in a `subscribe`. */
    canSkipItems?: true;
}

/** The route's answer: its HTTP status and its JSON body (`null` when it had none). */
export interface InteractiveResponse {
    v: typeof INTERACTIVE_VERSION;
    type: 'response';
    id: string;
    status: number;
    body: unknown;
}

/**
 * Why the transport could not give a request its route's answer, or a frame was refused. A route's own refusal (a 400, a 404, a 409) is a
 * `response`, never one of these.
 *
 * - `invalid_frame`: the envelope is not valid (`id` absent when it could not be read).
 * - `duplicate_id`: another open request or subscription has the id.
 * - `unsupported_route`: the target does not serve this method and path on the socket; HTTP still may.
 * - `unsupported_lane`: the target does not run this route on the lane named.
 * - `overloaded`: the session holds `maxPending` requests, or `maxSubscriptions` subscriptions.
 * - `timeout`: `timeoutMs` passed.
 * - `canceled`: the client canceled it.
 * - `response_too_large`: the answer is over `maxResponseBytes`.
 * - `unsupported_response`: the route answered with something that is not JSON.
 * - `revoked`: the credential stopped being valid before the route ran.
 * - `closing`: the target is shutting the session down.
 * - `internal`: the target failed outside the route.
 */
export const INTERACTIVE_ERROR_CODES = [
    'invalid_frame',
    'duplicate_id',
    'unsupported_route',
    'unsupported_lane',
    'overloaded',
    'timeout',
    'canceled',
    'response_too_large',
    'unsupported_response',
    'revoked',
    'closing',
    'internal',
] as const;
export type InteractiveErrorCode = (typeof INTERACTIVE_ERROR_CODES)[number];

export const INTERACTIVE_OUTCOMES = ['not_started', 'unknown', 'completed'] as const;
export type InteractiveOutcome = (typeof INTERACTIVE_OUTCOMES)[number];

export interface InteractiveError {
    v: typeof INTERACTIVE_VERSION;
    type: 'error';
    /** The request or subscription it answers; absent when the frame's id could not be read. */
    id?: string;
    code: InteractiveErrorCode;
    message: string;
    outcome: InteractiveOutcome;
    details?: unknown;
}

/** A subscription started: events after `cursor` follow. */
export interface InteractiveSubscribed {
    v: typeof INTERACTIVE_VERSION;
    type: 'subscribed';
    id: string;
    cursor: number;
    /** The server's newest cursor when the subscription started. When `head > cursor`, `caught-up` follows once missed events up to `head` have been sent or skipped. */
    head?: number;
    /** The gap was long, so its `stream.item` events do not follow: the client reads the streams it shows again. Every other event does. */
    itemsSkipped?: true;
}

/** Every missed event up to the head at subscribe time has been sent or skipped; events after this are live. */
export interface InteractiveCaughtUp {
    v: typeof INTERACTIVE_VERSION;
    type: 'caught-up';
    id: string;
    cursor: number;
}

/** One event of a subscription: the same `ClowdyEvent` that `GET /v1/events` sends as an SSE frame's data. */
export interface InteractiveEvent<Event = unknown> {
    v: typeof INTERACTIVE_VERSION;
    type: 'event';
    id: string;
    event: Event;
}

/** The feed cannot go on from `details.cursor`: the subscription is over, and the client takes a new snapshot. `details` is the 410 body's of `GET /v1/events`, or `behind` when too many non-message events were missed. */
export interface InteractiveResync {
    v: typeof INTERACTIVE_VERSION;
    type: 'resync';
    id: string;
    details: { reason: 'ahead' | 'pruned' | 'behind'; cursor: number; head: number; oldest?: number };
}

/** A subscription ended at the client's `unsubscribe`. */
export interface InteractiveUnsubscribed {
    v: typeof INTERACTIVE_VERSION;
    type: 'unsubscribed';
    id: string;
}

export type InteractiveServerFrame<Event = unknown> =
    | InteractiveReady
    | { v: typeof INTERACTIVE_VERSION; type: 'request-state'; id: string; state: 'queued' | 'started' }
    | InteractiveResponse
    | InteractiveError
    | InteractiveSubscribed
    | InteractiveCaughtUp
    | InteractiveEvent<Event>
    | InteractiveResync
    | InteractiveUnsubscribed;

/** The error a request gets when the transport ends it, with the outcome its stage implies: `not_started` before the route ran, `unknown` after. */
export function interactiveError(
    code: InteractiveErrorCode,
    message: string,
    outcome: InteractiveOutcome,
    id?: string,
    details?: unknown
): InteractiveError {
    return {
        v: INTERACTIVE_VERSION,
        type: 'error',
        ...(id !== undefined && { id }),
        code,
        message,
        outcome,
        ...(details !== undefined && { details }),
    };
}
