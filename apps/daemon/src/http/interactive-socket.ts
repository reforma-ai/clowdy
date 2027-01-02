import { INTERACTIVE_SUBPROTOCOL, isSlowRead, PROTOCOL_VERSION, tokenFromTerminalProtocols } from '@clowdy/protocol';

import { type ActorContext, LOCAL_OWNER_ACTOR } from '../actor';
import { protocolMismatch, tokenMatches } from './guard';
import { type InteractiveSession, SlowReadGate } from './interactive-session';
import { failure, unauthorized } from './responses';
import { resumeRefusal } from './sse';

import type { InteractiveLane, InteractiveMethod } from '@clowdy/protocol';
import type { Server } from 'bun';
import type { Store } from '../store';
import type { InteractiveFeed, InteractiveHost } from './interactive-session';

/** Interactive sockets the daemon holds at once; the next upgrade is refused with 503. */
export const MAX_INTERACTIVE_SOCKETS = 16;

/** Slow reads the daemon runs at once for all its interactive sessions together: three sessions' worth (a window, a browser and a device). */
export const MAX_SLOW_READS = 12;

/** One gate per daemon: the tunnels of a backend worker make a host each, and all of them share it with the local socket. */
const slowGates = new WeakMap<Store, SlowReadGate>();

function slowGateOf(store: Store): SlowReadGate {
    let gate = slowGates.get(store);
    if (!gate) {
        gate = new SlowReadGate(MAX_SLOW_READS);
        slowGates.set(store, gate);
    }
    return gate;
}

export interface InteractiveSocketData {
    interactive: InteractiveSession | undefined;
}

const ANY: readonly InteractiveLane[] = ['control', 'interactive', 'background'];
/** Commands and other writes never run as background work. */
const FOREGROUND: readonly InteractiveLane[] = ['control', 'interactive'];

interface Admitted {
    method: InteractiveMethod;
    pattern: RegExp;
    lanes: readonly InteractiveLane[];
}

const ID = '[^/]+';
const read = (pattern: string): Admitted => ({ method: 'GET', pattern: new RegExp(`^${pattern}$`), lanes: ANY });
const write = (method: 'POST' | 'PUT' | 'DELETE', pattern: string): Admitted => ({
    method,
    pattern: new RegExp(`^${pattern}$`),
    lanes: FOREGROUND,
});

/**
 * The routes the daemon serves on the interactive socket: the JSON reads and writes of the desktop, each answered by its HTTP route through
 * the same dispatch. Left out, and served over HTTP only: the event stream (`subscribe` replaces it), the other streams (git clone and sync,
 * file watch), uploads and downloads (attachments, images, file contents, the project icon), the daemon's shutdown, the database compaction
 * (the daemon answers nothing while it runs) and the pairing and links of the backend worker, which carry another service's credentials.
 */
export const INTERACTIVE_ROUTES: readonly Admitted[] = [
    read('/v1/health'),
    write('POST', '/v1/commands'),
    read('/v1/snapshot'),
    read('/v1/projects/info'),
    read(`/v1/projects/${ID}/snapshot`),
    read(`/v1/projects/${ID}/folder-removal`),
    read(`/v1/runs/${ID}/prompt-suggestion`),
    read(`/v1/runs/${ID}/child-results`),
    read(`/v1/runs/${ID}/items`),
    read(`/v1/chats/${ID}/items`),
    read(`/v1/chats/${ID}/workspace`),
    read(`/v1/projects/${ID}/workflow-runs`),
    read(`/v1/workflow-runs/${ID}`),
    read(`/v1/projects/${ID}/automation-runs`),
    read(`/v1/automation-runs/${ID}`),
    read(`/v1/automation-runs/${ID}/steps/${ID}/log`),
    write('POST', `/v1/projects/${ID}/automations/check`),
    write('POST', `/v1/projects/${ID}/automations/run`),
    read('/v1/agent-isolation'),
    write('POST', '/v1/agent-isolation'),
    read('/v1/power'),
    write('POST', '/v1/power'),
    read('/v1/database'),
    read('/v1/usage/counts'),
    read('/v1/browser-settings'),
    write('POST', '/v1/browser-settings'),
    read('/v1/browser-preview/setup'),
    write('POST', '/v1/browser-preview/setup'),
    write('POST', `/v1/projects/${ID}/browser-target`),
    read(`/v1/projects/${ID}/browser-tabs`),
    write('POST', `/v1/projects/${ID}/browser-tabs`),
    read('/v1/archive-retention'),
    write('POST', '/v1/archive-retention'),
    read('/v1/archive-retention/preview'),
    read('/v1/git-auto-sync'),
    write('POST', '/v1/git-auto-sync'),
    read('/v1/git-smart-mode'),
    write('POST', '/v1/git-smart-mode'),
    read('/v1/worktree-cleanup'),
    write('POST', '/v1/worktree-cleanup'),
    read('/v1/pull-request-attribution'),
    write('POST', '/v1/pull-request-attribution'),
    read('/v1/server-update'),
    write('POST', '/v1/server-update'),
    read('/v1/server-auto-update'),
    write('POST', '/v1/server-auto-update'),
    read('/v1/server-release-channel'),
    write('POST', '/v1/server-release-channel'),
    read(`/v1/projects/${ID}/git`),
    read(`/v1/projects/${ID}/chats/${ID}/pull-requests`),
    write('POST', `/v1/projects/${ID}/chats/${ID}/pull-requests`),
    write('DELETE', `/v1/projects/${ID}/chats/${ID}/pull-requests`),
    read(`/v1/projects/${ID}/chats/${ID}/outputs`),
    write('DELETE', `/v1/projects/${ID}/chats/${ID}/outputs`),
    read(`/v1/projects/${ID}/chats/${ID}/ci`),
    write('POST', `/v1/projects/${ID}/chats/${ID}/ci/rerun`),
    read(
        `/v1/projects/${ID}/git/(?:head|status|history|changes|branches|file|viewed|pull-request|pull-request-title|pull-request-ci|pull-requests|github-access)`
    ),
    write('POST', `/v1/projects/${ID}/git/viewed`),
    write('DELETE', `/v1/projects/${ID}/git/viewed`),
    write(
        'POST',
        `/v1/projects/${ID}/git/(?:pull-requests/archive|pull-request-ci/rerun|commit|discard|init|publish|fetch|pull|push|update|abort|merge|stash|stash-save|stash-save-selected|switch|branch-create|branch-delete|pull-request/create|message|github-access)`
    ),
    read(`/v1/projects/${ID}/worktrees`),
    read(`/v1/projects/${ID}/worktree-removal-options`),
    read(`/v1/projects/${ID}/worktree-removal-operations/${ID}`),
    read('/v1/git/(?:github|gitlab)/account'),
    read('/v1/git/clone-target'),
    read('/v1/git/space-clone-target'),
    read('/v1/fs/directories'),
    read('/v1/(?:github|gitlab|github/app|tools)'),
    write('POST', '/v1/(?:github|gitlab)/(?:install|sign-in|sign-in/cancel)'),
    write('POST', '/v1/tools/(?:install|ignore)'),
    write('POST', '/v1/github/app/(?:authorize|authorize/cancel|disconnect)'),
    write('POST', '/v1/gitlab/hosts'),
    write('DELETE', '/v1/gitlab/hosts'),
    read('/v1/git-identity'),
    write('POST', '/v1/git-identity'),
    read('/v1/ssh-key'),
    write('POST', '/v1/ssh-key'),
    write('POST', '/v1/ssh-key/rotate'),
    read(`/v1/projects/${ID}/(?:docs|files|annotation-draft-state|annotation-drafts)`),
    write('PUT', `/v1/projects/${ID}/annotation-draft-state`),
    write('DELETE', `/v1/projects/${ID}/annotation-drafts`),
    write('PUT', `/v1/projects/${ID}/chat-read`),
    write('PUT', `/v1/projects/${ID}/composer-drafts`),
    write('DELETE', `/v1/projects/${ID}/composer-drafts`),
    write('PUT', `/v1/projects/${ID}/new-chat-drafts/${ID}`),
    write('DELETE', `/v1/projects/${ID}/new-chat-drafts/${ID}`),
    write('PUT', `/v1/projects/${ID}/ui-order`),
    write('PUT', `/v1/projects/${ID}/worktree-names`),
    read(`/v1/projects/${ID}/annotation-capture-pins/${ID}`),
    write('PUT', `/v1/projects/${ID}/annotation-capture-pins/${ID}`),
    write('DELETE', `/v1/projects/${ID}/annotation-capture-pins/${ID}`),
    write('DELETE', `/v1/projects/${ID}/annotation-images/${ID}`),
    write('DELETE', `/v1/projects/${ID}/attachments/${ID}`),
    read('/v1/agents'),
    read(`/v1/agents/${ID}/models`),
    read('/v1/skills'),
    read('/v1/mcp'),
    write('POST', '/v1/mcp/(?:provider-config|probe|oauth/(?:start|finish|sign-out))'),
    read('/v1/servers'),
    write('POST', '/v1/servers/(?:start|stop)'),
    read('/v1/terminals'),
    write('POST', '/v1/terminals'),
    write('DELETE', `/v1/terminals/${ID}`),
    write('POST', `/v1/agents/${ID}/sign-in-terminal`),
    read(`/v1/projects/${ID}/path/resolve`),
    read(`/v1/projects/${ID}/fs/(?:list|find)`),
    write('POST', `/v1/projects/${ID}/fs/(?:folder|move|copy|delete|search|preview)`),
];

export function admitInteractive(method: InteractiveMethod, pathname: string): readonly InteractiveLane[] | undefined {
    return INTERACTIVE_ROUTES.find(route => route.method === method && route.pattern.test(pathname))?.lanes;
}

/** Exact admitted endpoint with wildcard path segments replaced, without ever logging query values or ids. */
export function describeInteractiveRoute(method: InteractiveMethod, pathname: string): string {
    const route = INTERACTIVE_ROUTES.find(route => route.method === method && route.pattern.test(pathname));
    if (!route) return 'unclassified';
    const indices = new RegExp(route.pattern.source.replaceAll(ID, `(${ID})`), 'd').exec(pathname)?.indices;
    if (!indices) return 'unclassified';
    let description = pathname;
    // Only the ID placeholders capture; every choice of a literal endpoint is a non-capturing group.
    for (const span of indices.slice(1).reverse()) {
        if (span) description = description.slice(0, span[0]) + ':id' + description.slice(span[1]);
    }
    return description;
}

/** Messages a client missed that are replayed to it one by one; past them, reading the few streams it shows again costs less than every chat's text. */
const MAX_REPLAYED_ITEMS = 100;
/** Non-message events a client missed that are replayed one by one; past them, a fresh compressed snapshot is smaller and avoids replaying stale state. */
export const MAX_REPLAYED_EVENTS = 200;

/** The daemon's change feed as a session follows it: the same rows, refusals and wake-ups as `GET /v1/events`. */
export function storeFeed(store: Store, actor: ActorContext = LOCAL_OWNER_ACTOR): InteractiveFeed {
    const mapRow = (row: { cursor: number; at: number; project_id: string; data: string }) => ({
        cursor: row.cursor,
        json: `{"cursor":${row.cursor},"at":${row.at},"projectId":${JSON.stringify(row.project_id)},"data":${row.data}}`,
    });

    return {
        head: () => store.headCursor(),
        refusal: cursor => resumeRefusal(store, cursor),
        tooFarBehind: (after, projectId) => store.hasMoreNonItemEventsAfter(after, MAX_REPLAYED_EVENTS, projectId),
        rows: (after, projectId, limit) => store.eventRowsAfter(after, projectId, limit, actor).map(mapRow),
        batch: (after, projectId, limit, skipItemsUpTo) => {
            const result = store.eventBatchAfter(after, projectId, limit, actor, skipItemsUpTo);
            return { rows: result.rows.map(mapRow), nextCursor: result.nextCursor };
        },
        skipItemsUpTo: after => (store.hasMoreItemsAfter(after, MAX_REPLAYED_ITEMS) ? store.headCursor() : undefined),
        wait: (ms, signal) =>
            new Promise(resolve => {
                const finish = () => {
                    clearTimeout(timer);
                    unsubscribe();
                    signal.removeEventListener('abort', finish);
                    resolve();
                };
                const timer = setTimeout(finish, ms);
                const unsubscribe = store.subscribe(finish);
                signal.addEventListener('abort', finish, { once: true });
                if (signal.aborted) finish();
            }),
    };
}

/** The daemon as a session's host: its routes, through `dispatch`, which is the HTTP router past its bearer check. */
export function daemonInteractiveHost(
    store: Store,
    dispatch: (request: Request) => Promise<Response>,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): InteractiveHost {
    return {
        protocol: PROTOCOL_VERSION,
        admit: admitInteractive,
        slow: { is: isSlowRead, gate: slowGateOf(store) },
        dispatch,
        feed: storeFeed(store, actor),
        diagnostics: { describeRoute: describeInteractiveRoute },
    };
}

/**
 * Upgrades `GET /v1/interactive`. Host and origin were checked by the caller, as for every request. The bearer comes as a subprotocol (a page
 * cannot set headers) or as `Authorization`; the session is made when the socket opens.
 */
export function openInteractiveSocket(
    request: Request,
    server: Server<InteractiveSocketData>,
    token: string,
    open: number
): Response | undefined {
    const offered = request.headers.get('sec-websocket-protocol');
    const bearer = tokenFromTerminalProtocols(offered);

    if (!tokenMatches(bearer === undefined ? request.headers.get('authorization') : `Bearer ${bearer}`, token))
        return unauthorized();
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
        return failure('invalid', 'Expected a WebSocket');
    if (!offered?.split(',').some(part => part.trim() === INTERACTIVE_SUBPROTOCOL))
        return failure('invalid', `Expected the ${INTERACTIVE_SUBPROTOCOL} subprotocol`, {
            supported: INTERACTIVE_SUBPROTOCOL,
        });
    if (protocolMismatch(new URL(request.url).searchParams.get('protocol')))
        return failure('invalid', `This daemon speaks protocol major ${PROTOCOL_VERSION}`, {
            supported: PROTOCOL_VERSION,
        });
    if (open >= MAX_INTERACTIVE_SOCKETS) return failure('unavailable', 'Too many interactive connections are open');

    return server.upgrade(request, {
        data: { interactive: undefined },
        headers: { 'sec-websocket-protocol': INTERACTIVE_SUBPROTOCOL },
    })
        ? undefined
        : failure('internal', 'The connection could not be upgraded');
}
