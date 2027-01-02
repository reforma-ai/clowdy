import { classifyRequest } from './requestScheduler';

import type { InteractiveLane, InteractiveMethod } from '@clowdy/protocol';

/**
 * Routes the desktop keeps on HTTP by the socket contract (https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/interactive-websocket/contract.md): streams, uploads and downloads
 * (`classifyRequest` names them `event` and `bulk`), and these. Everything else the desktop asks goes on the socket; a route the daemon does not
 * serve there fails with `unsupported_route`, which is the daemon's allowlist to extend, never a reason to try HTTP.
 */
const HTTP_ONLY: readonly RegExp[] = [
    // Asked bare, without the bearer and the protocol header, so a daemon of another protocol major still says which it is.
    /^\/v1\/health$/,
    /^\/v1\/events$/,
    /^\/v1\/shutdown$/,
    /^\/v1\/database\/compact$/,
    // Pairing this daemon with a collaboration backend and linking projects to it.
    /^\/v1\/backend-worker(?:\/.*)?$/,
    // Browser frames can exceed the interactive socket's JSON response budget.
    /^\/v1\/projects\/[^/]+\/browser-preview$/,
    // Admission uses the current Desktop credential on its own Cloud request.
    /^\/v1\/browser\/remote-turn$/,
    // The answer carries the password of an account, which no shared socket needs to see.
    /^\/v1\/sudo\/requests(?:\/[^/]+\/answer)?$/,
    /^\/v1\/projects\/[^/]+\/icon$/,
    /^\/v1\/git\/avatar$/,
    /^\/v1\/projects\/[^/]+\/path\/(?:image|file)$/,
    /^\/v1\/projects\/[^/]+\/chats\/[^/]+\/outputs\/[^/]+\/file$/,
    /^\/v1\/projects\/[^/]+\/fs\/(?:file|watch|watch-socket)$/,
];

/** Place-scoped Source Control reads use their own socket, not the general metadata or chat queues. */
export function isGitPlaceRead(method: string, pathname: string): boolean {
    return (
        method === 'GET' &&
        /^\/v1\/projects\/[^/]+\/git\/(?:status|history|changes|file|viewed|branches|pull-request(?:s|-title)?|github-access)$/.test(
            pathname
        )
    );
}

/** Remote provider reads must not occupy the local Git execution permits. */
const REMOTE_GIT_READ = /\/(?:pull-request(?:s|-title)?|github-access)$/;

const METHODS: readonly string[] = ['GET', 'POST', 'PUT', 'DELETE'] satisfies InteractiveMethod[];

/**
 * The socket lane a request runs on, or `undefined` for one that stays on HTTP. `control` for commands, `background` for the metadata reads
 * `classifyRequest` names (prefetch and lists), `interactive` for the rest of what a person waits for. On the Git socket,
 * local reads use interactive permits and remote provider reads use background permits.
 */
export function interactiveLane(
    method: string,
    pathname: string,
    accept: string | null = null
): InteractiveLane | undefined {
    if (!METHODS.includes(method)) return undefined;
    if (HTTP_ONLY.some(pattern => pattern.test(pathname))) return undefined;
    const kind = classifyRequest(pathname, method, accept);
    if (kind === 'event' || kind === 'bulk') return undefined;
    if (isGitPlaceRead(method, pathname)) return REMOTE_GIT_READ.test(pathname) ? 'background' : 'interactive';
    return kind === 'control' ? 'control' : kind === 'metadata' ? 'background' : 'interactive';
}
