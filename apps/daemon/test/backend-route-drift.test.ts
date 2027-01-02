import { describe, expect, test } from 'bun:test';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    BACKEND_WORKSPACE_OPERATIONS,
    type BackendWorkspaceMethod,
    type BackendWorkspaceTransport,
    classifyBackendWorkspaceRoute,
} from '@clowdy/protocol';

import { interactiveLane, isGitPlaceRead } from '../../../packages/app/src/daemon/interactiveRoutes';
import { fsRoutes } from '../src/http/fs-routes';
import { isFsWatchSocket } from '../src/http/fs-watch-socket';
import { admitInteractive, INTERACTIVE_ROUTES } from '../src/http/interactive-socket';
import { createRoutes, type Route, type RouteContext } from '../src/http/routes';
import { terminalRoutes, terminalStreamId } from '../src/http/terminals';

interface NativeEndpoint {
    method: BackendWorkspaceMethod;
    pattern: RegExp;
    transport: BackendWorkspaceTransport;
    source: string;
}

/**
 * Intentionally local-only daemon routes that must NEVER be exposed through the Cloud workspace tunnel.
 * Every entry is keyed by `<METHOD> <pattern.source>` and verified to be refused by `classifyBackendWorkspaceRoute`.
 */
const LOCAL_ONLY_ROUTES = new Set<string>([
    // Host shutdown stays local.
    'POST ^\\/v1\\/shutdown$',
    // Desktop-only browser bridge and settings.
    'GET ^\\/v1\\/browser-settings$',
    'POST ^\\/v1\\/browser-settings$',
    'GET ^\\/v1\\/browser\\/control$',
    'GET ^\\/v1\\/browser\\/tabs$',
    // Local OS Trash coordination (requires desktop shell with no origin).
    'GET ^\\/v1\\/projects\\/([^/]+)\\/folder-trash$',
    'POST ^\\/v1\\/projects\\/([^/]+)\\/folder-trash$',
    // Local installer admission hook (`localOnly: true`).
    'POST ^\\/v1\\/server-auto-update\\/prepare$',
    // Backend worker pairing, links, and physical client trust confirmation codes.
    'GET ^\\/v1\\/backend-worker$',
    'GET ^\\/v1\\/backend-worker\\/client-trust\\/([^/]+)$',
    'POST ^\\/v1\\/backend-worker\\/client-trust\\/([^/]+)\\/code$',
    'POST ^\\/v1\\/backend-worker\\/client-trust\\/([^/]+)\\/confirm-desktop$',
    'POST ^\\/v1\\/backend-worker\\/links\\/verify$',
    'POST ^\\/v1\\/backend-worker\\/map-folder$',
    'POST ^\\/v1\\/backend-worker\\/pair$',
    'DELETE ^\\/v1\\/backend-worker\\/memberships\\/([^/]+)$',
    'PUT ^\\/v1\\/backend-worker\\/links\\/([^/]+)$',
    // Raw raster avatar proxy intentionally stays local HTTP-only (remote workers fall back to initials).
    'GET ^\\/v1\\/git\\/avatar$',
]);

/**
 * Worker-tunnel-only operations that intentionally do NOT exist on the local loopback daemon HTTP server.
 * Native Desktop browsing uses its own view and hosted browsing attaches through the worker.
 */
const TUNNEL_ONLY_OPERATIONS = new Set<string>([
    'browser-tunnel',
    'hosted-browser-stream',
    'remote-browser-control',
    'ssh-agent-relay',
    // Cloud asks these of the worker, which answers them itself.
    'automation-readiness',
    'automation-run-start',
    'automation-run-retry',
    'automation-run-answer',
    'automation-run-message',
    'automation-runs-progress',
    'automation-runs-stop',
]);

/** Routes whose native response is SSE (`text/event-stream`). */
const SSE_ROUTE_KEYS = new Set<string>([
    'GET ^\\/v1\\/events$',
    'GET ^\\/v1\\/projects\\/([^/]+)\\/fs\\/watch$',
    'POST ^\\/v1\\/git\\/clone$',
    'POST ^\\/v1\\/projects\\/([^/]+)\\/git\\/sync$',
]);

const DRAFT_UUID = 'a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';

/** Required query strings needed to form a valid canonical target for routes with mandatory params. */
const REQUIRED_QUERY_BY_PATH = new Map<string, string>([
    ['/v1/projects/prj_1/fs/list', 'folderId=fld_1'],
    ['/v1/projects/prj_1/fs/file', 'folderId=fld_1&path=src/app.ts'],
    ['/v1/projects/prj_1/fs/watch', 'folderId=fld_1'],
    ['/v1/projects/prj_1/fs/watch-socket', 'folderId=fld_1'],
    ['/v1/projects/prj_1/fs/find', 'folderId=fld_1&query=app'],
    ['/v1/projects/prj_1/path/resolve', 'folderId=fld_1&path=src/app.ts'],
    ['/v1/projects/prj_1/path/file', 'folderId=fld_1&path=docs/a.txt'],
    ['/v1/projects/prj_1/path/image', 'folderId=fld_1&path=docs/a.png'],
    ['/v1/projects/prj_1/folder-removal', 'folderId=fld_1'],
    ['/v1/projects/prj_1/annotation-draft-state', 'draftId=cht_1'],
    ['/v1/projects/prj_1/annotation-drafts', `draftId=${encodeURIComponent(`@new-chat:prj_1:${DRAFT_UUID}`)}`],
    ['/v1/projects/prj_1/annotation-capture-pins/pin_1', 'draftId=cht_1'],
    ['/v1/projects/prj_1/annotation-images', 'draftId=cht_1&name=shot.png'],
    ['/v1/projects/prj_1/annotation-images/att_1', 'draftId=cht_1'],
    ['/v1/projects/prj_1/composer-drafts', 'key=cht_1'],
    ['/v1/projects/prj_1/git/head', 'folderId=fld_1'],
    ['/v1/projects/prj_1/git/status', 'folderId=fld_1'],
    ['/v1/projects/prj_1/git/history', 'folderId=fld_1'],
    ['/v1/projects/prj_1/git/changes', 'folderId=fld_1&scope=all'],
    ['/v1/projects/prj_1/git/branches', 'folderId=fld_1'],
    ['/v1/projects/prj_1/git/file', 'folderId=fld_1&path=src/app.ts'],
    ['/v1/projects/prj_1/git/viewed', 'folderId=fld_1&path=src/app.ts'],
    ['/v1/projects/prj_1/git/pull-request', 'folderId=fld_1'],
    ['/v1/projects/prj_1/git/pull-request-title', 'url=https%3A%2F%2Fgithub.com%2Facme%2Fapp%2Fpull%2F1'],
    ['/v1/projects/prj_1/git/pull-request-ci', 'url=https%3A%2F%2Fgithub.com%2Facme%2Fapp%2Fpull%2F1'],
    ['/v1/projects/prj_1/git/pull-requests', 'folderId=fld_1&branch=main'],
    ['/v1/projects/prj_1/chats/cht_1/pull-requests', 'url=https%3A%2F%2Fgithub.com%2Facme%2Fapp%2Fpull%2F1'],
    ['/v1/projects/prj_1/chats/cht_1/outputs', 'id=cho_1'],
    ['/v1/projects/prj_1/git/github-access', 'folderId=fld_1'],
    ['/v1/git/gitlab/account', 'host=gitlab.com'],
    ['/v1/git/space-clone-target', 'spaceId=spc_1&spaceName=Space'],
    ['/v1/gitlab/hosts', 'host=gitlab.example.com'],
    ['/v1/servers', 'projectId=prj_1&folderId=fld_1'],
    ['/v1/terminals', 'projectId=prj_1'],
    ['/v1/projects/prj_1/worktree-removal-options', 'folderId=fld_1&workspaceId=wsp_1'],
    ['/v1/archive-retention/preview', 'value=7'],
    ['/v1/git/space-clone-target', 'spaceId=spc_1&spaceName=Site'],
]);

function queryFor(method: BackendWorkspaceMethod, path: string): string {
    // Only GET/DELETE use query strings on routes where POST shares the same path (e.g. git/viewed, chat pull-requests, gitlab/hosts).
    if (method === 'POST') {
        if (path === '/v1/projects/prj_1/annotation-images') return REQUIRED_QUERY_BY_PATH.get(path)!;
        return '';
    }
    if (method === 'GET' && path === '/v1/projects/prj_1/git/viewed') return 'folderId=fld_1';
    if (method === 'GET' && path === '/v1/projects/prj_1/chats/cht_1/pull-requests') return '';
    if (method === 'GET' && path === '/v1/projects/prj_1/chats/cht_1/outputs') return '';
    return REQUIRED_QUERY_BY_PATH.get(path) ?? '';
}

/** Expands a daemon route regex (including `(?:a|b)` or `(a|b)` alternations and capture segments) into concrete sample paths. */
function expandPatternSamples(pattern: RegExp): string[] {
    let template = pattern.source.replace(/^\^/, '').replace(/\$$/, '').replaceAll('\\/', '/');
    // Normalize optional non-capturing suffix like `(?:/update)?`.
    const expandOptional = (text: string): string[] => {
        const match = /\(\?:([^()]+)\)\?/.exec(text);
        if (!match) return [text];
        const before = text.slice(0, match.index);
        const after = text.slice(match.index + match[0].length);
        return [...expandOptional(before + after), ...expandOptional(before + match[1] + after)];
    };
    const expandAlternations = (text: string): string[] => {
        const match = /\((?:\?:)?([^()|]+(?:\|[^()|]+)+)\)/.exec(text);
        if (!match) return [text];
        const before = text.slice(0, match.index);
        const after = text.slice(match.index + match[0].length);
        return match[1].split('|').flatMap(branch => expandAlternations(before + branch + after));
    };

    const rawPaths = expandOptional(template).flatMap(expandAlternations);
    return rawPaths.map(raw => {
        // Fill concrete typed IDs by preceding path segment so project/chat/run/task/pin/draft validations pass cleanly.
        return raw
            .replaceAll('([^/]+)', 'ID_SEG')
            .replaceAll('[^/]+', 'ID_SEG')
            .replaceAll('[A-Za-z0-9_-]{1,200}', 'ID_SEG')
            .replace(/\/projects\/ID_SEG/g, '/projects/prj_1')
            .replace(/\/chats\/ID_SEG/g, '/chats/cht_1')
            .replace(/\/runs\/ID_SEG/g, '/runs/run_1')
            .replace(/\/tasks\/ID_SEG/g, '/tasks/tsk_1')
            .replace(/\/terminals\/ID_SEG/g, '/terminals/trm_1')
            .replace(/\/agents\/ID_SEG/g, '/agents/codex')
            .replace(/\/workflow-runs\/ID_SEG/g, '/workflow-runs/wfr_1')
            .replace(/\/annotation-capture-pins\/ID_SEG/g, '/annotation-capture-pins/pin_1')
            .replace(/\/annotation-images\/ID_SEG/g, '/annotation-images/att_1')
            .replace(/\/attachments\/ID_SEG/g, '/attachments/att_1')
            .replace(/\/new-chat-drafts\/ID_SEG/g, '/new-chat-drafts/drf_1')
            .replace(/\/worktree-removal-operations\/ID_SEG/g, '/worktree-removal-operations/op_1')
            .replace(/\/items\/ID_SEG/g, '/items/itm_1')
            .replace(/\/images\/ID_SEG/g, '/images/img_1')
            .replace(/ID_SEG/g, 'id_1');
    });
}

function collectNativeEndpoints(): NativeEndpoint[] {
    const stubContext = {
        services: {},
        startedAt: 0,
        version: '0.0.0',
        shutdown: () => {},
        keepOpen: () => {},
    } as unknown as RouteContext;

    const toEndpoint = (route: Pick<Route, 'method' | 'pattern'>, source: string): NativeEndpoint => {
        const key = `${route.method} ${route.pattern.source}`;
        return {
            method: route.method,
            pattern: route.pattern,
            transport: SSE_ROUTE_KEYS.has(key) ? 'sse' : 'http',
            source,
        };
    };

    const httpRoutes: NativeEndpoint[] = [
        ...createRoutes(stubContext).map(r => toEndpoint(r, 'routes.ts')),
        ...fsRoutes(stubContext).map(r => toEndpoint(r, 'fs-routes.ts')),
        ...terminalRoutes(stubContext).map(r => toEndpoint(r, 'terminals.ts')),
    ];

    // WebSocket upgrade endpoints wired directly in `apps/daemon/src/http/server.ts`.
    const wsRoutes: NativeEndpoint[] = [
        { method: 'GET', pattern: /^\/v1\/interactive$/, transport: 'websocket', source: 'server.ts' },
        {
            method: 'GET',
            pattern: /^\/v1\/terminals\/([^/]+)\/stream$/,
            transport: 'websocket',
            source: 'terminals.ts',
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/fs\/watch-socket$/,
            transport: 'websocket',
            source: 'fs-watch-socket.ts',
        },
        { method: 'GET', pattern: /^\/v1\/browser\/control$/, transport: 'websocket', source: 'server.ts' },
        { method: 'GET', pattern: /^\/v1\/browser\/tabs$/, transport: 'websocket', source: 'server.ts' },
    ];

    // Sanity check that server WebSocket helpers agree with our declared patterns.
    expect(
        terminalStreamId(new Request('http://127.0.0.1/v1/terminals/trm_1/stream'), '/v1/terminals/trm_1/stream')
    ).toBe('trm_1');
    expect(
        isFsWatchSocket(
            new Request('http://127.0.0.1/v1/projects/prj_1/fs/watch-socket'),
            '/v1/projects/prj_1/fs/watch-socket'
        )
    ).toBe(true);

    return [...httpRoutes, ...wsRoutes];
}

describe('daemon route <-> protocol Operation Registry 1:1 drift check', () => {
    const endpoints = collectNativeEndpoints();

    test('every registered daemon route either maps cleanly in classifyBackendWorkspaceRoute or is explicitly LOCAL_ONLY', () => {
        const seenLocalOnly = new Set<string>();
        const unmapped: string[] = [];

        for (const endpoint of endpoints) {
            const key = `${endpoint.method} ${endpoint.pattern.source}`;
            const samples = expandPatternSamples(endpoint.pattern);
            expect(samples.length).toBeGreaterThan(0);

            for (const samplePath of samples) {
                expect(endpoint.pattern.test(samplePath)).toBe(true);
                const query = queryFor(endpoint.method, samplePath);
                const target = query ? `${samplePath}?${query}` : samplePath;

                if (LOCAL_ONLY_ROUTES.has(key)) {
                    seenLocalOnly.add(key);
                    for (const transport of ['http', 'sse', 'websocket'] as const) {
                        expect(classifyBackendWorkspaceRoute(endpoint.method, target, transport)).toBeNull();
                    }
                    continue;
                }

                const classified = classifyBackendWorkspaceRoute(endpoint.method, target, endpoint.transport);
                if (!classified) {
                    unmapped.push(`${endpoint.source}: ${endpoint.method} ${target} (${endpoint.transport})`);
                    continue;
                }
                expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(classified.operation);
            }
        }

        expect(unmapped).toEqual([]);
        expect([...LOCAL_ONLY_ROUTES].filter(key => !seenLocalOnly.has(key))).toEqual([]);
    });

    test('file preview is a member operation backed by the native POST route', () => {
        const route = classifyBackendWorkspaceRoute('POST', '/v1/projects/prj_1/fs/preview', 'http');
        expect(route?.operation).toBe('fs-preview');
        expect(route?.ownerOnly).not.toBe(true);
        expect(
            endpoints.some(
                endpoint => endpoint.method === 'POST' && endpoint.pattern.test('/v1/projects/prj_1/fs/preview')
            )
        ).toBe(true);
    });

    test('every operation and path in BACKEND_WORKSPACE_OPERATIONS maps to an actual native daemon route', () => {
        const phantom: string[] = [];

        for (const spec of BACKEND_WORKSPACE_OPERATIONS) {
            if (TUNNEL_ONLY_OPERATIONS.has(spec.operation)) {
                for (const pathRegex of spec.paths) {
                    for (const samplePath of expandPatternSamples(pathRegex)) {
                        const matched = endpoints.some(
                            endpoint =>
                                endpoint.method === spec.method &&
                                endpoint.transport === spec.transport &&
                                endpoint.pattern.test(samplePath)
                        );
                        expect(matched).toBe(false);
                    }
                }
                continue;
            }
            for (const pathRegex of spec.paths) {
                const samples = expandPatternSamples(pathRegex);
                expect(samples.length).toBeGreaterThan(0);

                for (const samplePath of samples) {
                    const matched = endpoints.some(
                        endpoint =>
                            endpoint.method === spec.method &&
                            endpoint.transport === spec.transport &&
                            endpoint.pattern.test(samplePath)
                    );
                    if (!matched) {
                        phantom.push(`${spec.operation}: ${spec.method} ${samplePath} (${spec.transport})`);
                    }
                }
            }
        }

        expect(phantom).toEqual([]);
    });

    test('interactiveRoutes.ts stays aligned with the Operation Registry and daemon interactive allowlist', () => {
        // Every SSE, WebSocket, and binary-body remote operation must stay off the interactive JSON socket.
        for (const spec of BACKEND_WORKSPACE_OPERATIONS) {
            if (spec.transport === 'http' && spec.body !== 'bytes') continue;
            for (const pathRegex of spec.paths) {
                for (const samplePath of expandPatternSamples(pathRegex)) {
                    if (spec.transport === 'websocket') continue;
                    const accept = spec.transport === 'sse' ? 'text/event-stream' : null;
                    expect(interactiveLane(spec.method, samplePath, accept)).toBeUndefined();
                }
            }
        }

        // Every Git place read recognized by `interactiveRoutes.ts` must classify cleanly in the Operation Registry.
        for (const suffix of [
            'status',
            'history',
            'changes',
            'file',
            'viewed',
            'branches',
            'pull-request',
            'pull-requests',
            'github-access',
        ]) {
            const path = `/v1/projects/prj_1/git/${suffix}`;
            expect(isGitPlaceRead('GET', path)).toBe(true);
            expect(interactiveLane('GET', path)).toBeDefined();
            expect(admitInteractive('GET', path)).toBeDefined();
            const query = queryFor('GET', path);
            const target = query ? `${path}?${query}` : path;
            const classified = classifyBackendWorkspaceRoute('GET', target, 'http');
            expect(classified).not.toBeNull();
            expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(classified!.operation);
        }

        // Every non-binary HTTP operation in BACKEND_WORKSPACE_OPERATIONS that interactiveRoutes.ts
        // routes to `/v1/interactive` must be admitted by the daemon's interactive allowlist on that lane.
        const missingFromInteractive: string[] = [];
        for (const spec of BACKEND_WORKSPACE_OPERATIONS) {
            if (spec.transport !== 'http' || spec.body === 'bytes') continue;
            if (TUNNEL_ONLY_OPERATIONS.has(spec.operation)) continue;
            for (const pathRegex of spec.paths) {
                for (const samplePath of expandPatternSamples(pathRegex)) {
                    const lane = interactiveLane(spec.method, samplePath);
                    if (lane === undefined) continue;
                    const admittedLanes = admitInteractive(spec.method, samplePath);
                    if (!admittedLanes || !admittedLanes.includes(lane)) {
                        missingFromInteractive.push(
                            `${spec.operation}: ${spec.method} ${samplePath} (lane=${lane}, admitted=${admittedLanes?.join(',') ?? 'none'})`
                        );
                    }
                }
            }
        }
        expect(missingFromInteractive).toEqual([]);

        // Every non-local-only route admitted on `/v1/interactive` must map to a non-binary HTTP operation in the registry.
        const localInteractivePaths = new Set(['/v1/browser-settings']);
        for (const admitted of INTERACTIVE_ROUTES) {
            for (const samplePath of expandPatternSamples(admitted.pattern)) {
                if (localInteractivePaths.has(samplePath)) continue;
                const query = queryFor(admitted.method as BackendWorkspaceMethod, samplePath);
                const target = query ? `${samplePath}?${query}` : samplePath;
                const classified = classifyBackendWorkspaceRoute(admitted.method, target, 'http');
                expect(classified).not.toBeNull();
            }
        }
    });
});
