import { describe, expect, test } from 'vitest';

import { daemonFailureEnvelope, MAX_ATTACHMENT_BYTES, PROTOCOL_VERSION } from './api';
import {
    BACKEND_WORKSPACE_BASE_OPERATIONS,
    BACKEND_WORKSPACE_COMMAND_POLICY,
    BACKEND_WORKSPACE_COMMAND_TYPES,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    BACKEND_WORKSPACE_OPERATIONS,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    backendWorkspaceMaxBodyBytes,
    classifyBackendWorkspaceHttpRoute,
    classifyBackendWorkspaceRoute,
    getBackendWorkspaceOperation,
    isOwnerOnlyWorkspaceCommand,
    isOwnerOnlyWorkspaceMutation,
    MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES,
    MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
    MAX_BACKEND_WORKSPACE_BATCH,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    memberRequestRevision,
    negotiateBackendWorkspaceOperations,
    parseBackendWorkspaceBody,
    validateBackendWorkspaceJsonBody,
    workspaceCommandRevision,
} from './backendWorkspace';
import { commandSchema } from './commands';
import { supportsWorkspace, WORKSPACE_CONTRACT_REVISION } from './workspaceCapabilities';

describe('workspace route boundary', () => {
    test('admits file previews for members with a confined place path', () => {
        const route = '/v1/projects/prj_1/fs/preview';
        const classified = classifyBackendWorkspaceRoute('POST', route, 'http');
        expect(classified?.operation).toBe('fs-preview');
        expect(classified?.ownerOnly).not.toBe(true);
        const body = { folderId: 'fld_1', workspaceId: 'wsp_1', path: 'pages/layout.html' };
        expect(parseBackendWorkspaceBody('fs-preview', JSON.stringify(body))).toBe(JSON.stringify(body));
        for (const path of ['', '.', '..', '../secret', '/tmp/secret', 'a/../b', 'a\\b', 'a\0b', '~/file', 'C:/file']) {
            expect(parseBackendWorkspaceBody('fs-preview', JSON.stringify({ ...body, path })), path).toBeNull();
        }
        expect(parseBackendWorkspaceBody('fs-preview', JSON.stringify({ path: 'index.html' }))).toBeNull();
        expect(parseBackendWorkspaceBody('fs-preview', JSON.stringify({ ...body, extra: true }))).toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', route, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', route, 'websocket')).toBeNull();
    });

    test('admits hosted Browser streaming only for an explicit supported version and session', () => {
        const path = '/v1/projects/prj_1/browser-preview/stream';
        const session = 'sessionId=a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';
        const target = `${path}?${session}&version=1`;
        expect(classifyBackendWorkspaceRoute('GET', target, 'websocket')).toMatchObject({
            operation: 'hosted-browser-stream',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceRoute('GET', target, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', target, 'websocket')).toBeNull();
        for (const query of [session, 'version=1', `${session}&version=2`, `${session}&version=1&version=1`]) {
            expect(classifyBackendWorkspaceRoute('GET', `${path}?${query}`, 'websocket')).toBeNull();
        }
    });

    test('allows owner-only browser preview actions for a project and refuses other protocols and commands', () => {
        const sessionId = 'a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';
        const route = '/v1/projects/prj_1/browser-preview';
        const open = { action: 'open', sessionId, url: 'http://localhost:9000/' };
        expect(classifyBackendWorkspaceRoute('POST', route, 'http')).toMatchObject({
            operation: 'hosted-browser',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceRoute('POST', route, 'websocket')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', `${route}?stream=1`, 'http')?.operation).toBe('hosted-browser');
        expect(classifyBackendWorkspaceRoute('POST', `${route}?stream=0`, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', `${route}?target=prj_2`, 'http')).toBeNull();
        expect(JSON.parse(parseBackendWorkspaceBody('hosted-browser', JSON.stringify(open)) ?? 'null')).toEqual(open);
        const viewport = { width: 402, height: 874, deviceScaleFactor: 3, mobile: true, device: 'iphone-18-pro' };
        const emulate = { action: 'viewport', sessionId, viewport };
        expect(JSON.parse(parseBackendWorkspaceBody('hosted-browser', JSON.stringify(emulate)) ?? 'null')).toEqual(
            emulate
        );
        for (const action of [
            { ...open, url: 'file:///tmp/fixture.html' },
            { ...open, url: 'https://owner:secret@example.test/' },
            { action: 'evaluate', sessionId, expression: '1 + 1' },
            { action: 'click', sessionId, x: 1.1, y: 0.5 },
            { ...emulate, viewport: { ...viewport, width: 3840, height: 3840 } },
        ]) {
            expect(parseBackendWorkspaceBody('hosted-browser', JSON.stringify(action))).toBeNull();
        }
    });

    test('admits owner-only desktop browser tab routes and refuses local app socket or invalid bodies', () => {
        const sessionId = 'a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';
        const route = '/v1/projects/prj_1/browser-tabs';
        expect(classifyBackendWorkspaceRoute('GET', route, 'http')).toMatchObject({
            operation: 'device-browser-tabs',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceRoute('POST', route, 'http')).toMatchObject({
            operation: 'device-browser-tab',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceRoute('GET', `${route}?extra=1`, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', route, 'websocket')).toBeNull();
        for (const transport of ['http', 'sse', 'websocket'] as const) {
            expect(classifyBackendWorkspaceRoute('GET', '/v1/browser/tabs', transport)).toBeNull();
        }
        for (const valid of [
            { action: 'attach', sessionId, tabId: 'tab_1' },
            { action: 'open', sessionId, url: 'https://example.test/page' },
            { action: 'close', tabId: 'tab_1' },
        ]) {
            expect(
                JSON.parse(parseBackendWorkspaceBody('device-browser-tab', JSON.stringify(valid)) ?? 'null')
            ).toEqual(valid);
        }
        for (const bad of [
            { action: 'open', sessionId, url: 'file:///tmp/secret.html' },
            { action: 'open', sessionId, url: 'https://user:pass@example.test/' },
            { action: 'attach', sessionId: 'not-a-uuid', tabId: 'tab_1' },
            { action: 'close', tabId: 'tab_1', extra: true },
            { action: 'detach', tabId: 'tab_1' },
        ]) {
            expect(parseBackendWorkspaceBody('device-browser-tab', JSON.stringify(bad))).toBeNull();
        }
    });

    test.each(['discover', 'attach'])('admits owner-only Space folder %s on HTTP', action => {
        const target = `/v1/backend-worker/space-folders/${action}`;
        expect(classifyBackendWorkspaceRoute('POST', target, 'http')).toMatchObject({
            operation: `space-folders-${action}`,
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceRoute('POST', target, 'sse')).toBeNull();
    });

    test.each([
        ['GET', 'annotation-drafts', 'annotation-drafts-get', false],
        ['DELETE', 'annotation-drafts', 'annotation-drafts-delete', false],
        ['GET', 'annotation-draft-state', 'annotation-draft-state-get', true],
        ['PUT', 'annotation-draft-state', 'annotation-draft-state-put', true],
        ['GET', 'annotation-capture-pins/pin_1', 'annotation-capture-pin-get', true],
        ['PUT', 'annotation-capture-pins/pin_1', 'annotation-capture-pin-put', true],
        ['DELETE', 'annotation-capture-pins/pin_1', 'annotation-capture-pin-delete', true],
        ['POST', 'annotation-images', 'annotation-image-upload', true],
        ['GET', 'annotation-images/att_1', 'annotation-image-read', true],
        ['DELETE', 'annotation-images/att_1', 'annotation-image-delete', true],
    ])('admits %s %s for a new chat draft in the routed project', (method, endpoint, operation, acceptsChat) => {
        const id = 'a8db1f5c-94a2-49c7-a2c0-b2b6d29cc9a5';
        const path = `/v1/projects/p1/${endpoint}`;
        const route = (draftId: string) => `${path}?draftId=${encodeURIComponent(draftId)}`;
        expect(classifyBackendWorkspaceRoute(method, route(`@new-chat:p1:${id}`), 'http')?.operation).toBe(operation);
        expect(classifyBackendWorkspaceRoute(method, route(`@new-chat:ask-p1:${id}`), 'http')?.operation).toBe(
            operation
        );
        expect(classifyBackendWorkspaceRoute(method, route('cht_1'), 'http')?.operation).toBe(
            acceptsChat ? operation : undefined
        );
        expect(classifyBackendWorkspaceRoute(method, route(`@new-chat:p2:${id}`), 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute(method, route('@new-chat:p1:invalid'), 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute(method, path, 'http')).toBeNull();
    });

    test('admits native interactive, fs-watch-socket, server, and removal routes while refusing chat-* aliases and admin routes', () => {
        expect(classifyBackendWorkspaceRoute('GET', '/v1/interactive?protocol=1', 'websocket')?.operation).toBe(
            'interactive'
        );
        expect(classifyBackendWorkspaceRoute('GET', '/v1/interactive?protocol=1', 'http')).toBeNull();
        expect(
            classifyBackendWorkspaceRoute('GET', '/v1/projects/p1/fs/watch-socket?folderId=f1', 'websocket')?.operation
        ).toBe('fs-watch-socket');
        expect(
            classifyBackendWorkspaceRoute(
                'GET',
                '/v1/projects/p1/worktree-removal-options?folderId=f1&workspaceId=w1',
                'http'
            )?.operation
        ).toBe('worktree-removal-options');
        expect(classifyBackendWorkspaceRoute('GET', '/v1/skills?projectId=p1', 'http')?.operation).toBe('skills-list');
        expect(classifyBackendWorkspaceRoute('GET', '/v1/fs/directories?path=%2Fsrv', 'http')).toEqual({
            operation: 'fs-directories',
            transport: 'http',
            method: 'GET',
            target: '/v1/fs/directories?path=%2Fsrv',
            ownerOnly: true,
        });

        for (const ownerTarget of [
            ['GET', '/v1/github', 'http'],
            ['GET', '/v1/gitlab', 'http'],
            ['GET', '/v1/git-identity', 'http'],
            ['POST', '/v1/git-identity', 'http'],
            ['GET', '/v1/ssh-key', 'http'],
            ['POST', '/v1/ssh-key', 'http'],
            ['POST', '/v1/ssh-key/rotate', 'http'],
            ['POST', '/v1/agents/codex/sign-in-terminal', 'http'],
            ['POST', '/v1/mcp/provider-config', 'http'],
            ['GET', '/v1/server-update', 'http'],
            ['POST', '/v1/server-update', 'http'],
            ['GET', '/v1/server-auto-update', 'http'],
            ['POST', '/v1/server-auto-update', 'http'],
            ['GET', '/v1/server-release-channel', 'http'],
            ['POST', '/v1/server-release-channel', 'http'],
            ['GET', '/v1/power', 'http'],
            ['POST', '/v1/power', 'http'],
            ['GET', '/v1/archive-retention', 'http'],
            ['POST', '/v1/archive-retention', 'http'],
            ['GET', '/v1/archive-retention/preview?value=7', 'http'],
            ['GET', '/v1/database', 'http'],
            ['GET', '/v1/usage/counts', 'http'],
            ['POST', '/v1/database/compact', 'http'],
        ] as const) {
            expect(classifyBackendWorkspaceRoute(ownerTarget[0], ownerTarget[1], ownerTarget[2])).toEqual({
                operation: expect.any(String),
                transport: ownerTarget[2],
                method: ownerTarget[0],
                target: ownerTarget[1],
                ownerOnly: true,
            });
        }

        for (const memberMcpTarget of [
            ['GET', '/v1/mcp', 'http', 'mcp-list'],
            ['GET', '/v1/mcp?projectId=prj_1', 'http', 'mcp-list'],
            ['POST', '/v1/mcp/probe', 'http', 'mcp-probe'],
            ['POST', '/v1/mcp/oauth/start', 'http', 'mcp-oauth-start'],
            ['POST', '/v1/mcp/oauth/finish', 'http', 'mcp-oauth-finish'],
            ['POST', '/v1/mcp/oauth/sign-out', 'http', 'mcp-oauth-sign-out'],
            ['GET', '/v1/sudo/requests', 'http', 'sudo-requests'],
            ['POST', '/v1/sudo/requests/sud_123/answer', 'http', 'sudo-answer'],
        ] as const) {
            expect(classifyBackendWorkspaceRoute(memberMcpTarget[0], memberMcpTarget[1], memberMcpTarget[2])).toEqual({
                operation: memberMcpTarget[3],
                transport: memberMcpTarget[2],
                method: memberMcpTarget[0],
                target: memberMcpTarget[1],
            });
        }

        for (const denied of [
            ['POST', '/v1/shutdown', 'http'],
            ['POST', '/v1/backend-worker/pair', 'http'],
            ['GET', '/v1/browser/control', 'websocket'],
            ['GET', '/v1/browser-settings', 'http'],
            ['GET', '/v1/archive-retention/preview?value=99', 'http'],
            ['GET', '/v1/archive-retention/preview', 'http'],
            ['GET', '/v1/spaces/spc_1/chats/cht_1/binding', 'http'],
            ['POST', '/v1/spaces/spc_1/chats/cht_1/git/commit', 'http'],
            ['POST', '/v1/spaces/spc_1/chats/cht_1/worktree/removal-preview', 'http'],
            ['GET', '/v1/spaces/s/chats/c/servers', 'http'],
        ] as const) {
            expect(classifyBackendWorkspaceRoute(denied[0], denied[1], denied[2])).toBeNull();
        }
    });
    test.each([
        ['/v1/health', 'http', 'health'],
        ['/v1/snapshot', 'http', 'snapshot'],
        ['/v1/events?cursor=42&projectId=prj_1', 'sse', 'events'],
        ['/v1/terminals/term_1/stream', 'websocket', 'terminal-stream'],
        ['/v1/projects/prj_1/fs/list?folderId=fld_1&path=src/app&depth=2', 'http', 'fs-list'],
        ['/v1/projects/prj_1/fs/list?folderId=fld_1&workspaceId=wsp_1', 'http', 'fs-list'],
        ['/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%20b%2Fc.txt', 'http', 'fs-read'],
        ['/v1/projects/prj_1/fs/watch?folderId=fld_1&workspaceId=wsp_1', 'sse', 'fs-watch'],
    ])('classifies the supported daemon target %s', (target, transport, operation) => {
        expect(classifyBackendWorkspaceRoute('GET', target, transport)).toEqual({
            operation,
            transport,
            method: 'GET',
            target,
        });
    });

    test('admits a file write only as PUT of one named file', () => {
        const target = '/v1/projects/prj_1/fs/file?folderId=fld_1&path=src/a.ts';
        expect(classifyBackendWorkspaceRoute('PUT', target, 'http')).toEqual({
            operation: 'fs-write',
            transport: 'http',
            method: 'PUT',
            target,
        });
        expect(classifyBackendWorkspaceRoute('PUT', '/v1/projects/prj_1/fs/list?folderId=fld_1', 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('PUT', '/v1/projects/prj_1/fs/watch?folderId=fld_1', 'sse')).toBeNull();
        expect(classifyBackendWorkspaceRoute('PUT', '/v1/health', 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('DELETE', target, 'http')).toBeNull();
    });

    test.each([
        '/v1/projects/prj_1/fs/file?folderId=fld_1',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=',
        '/v1/projects/prj_1/fs/file?path=a.txt',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=..%2Fsecret',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%2F..%2Fb',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=%2Fetc%2Fpasswd',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=C%3A%2FWindows%2Fwin.ini',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%00b',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%2F%2Fb',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a.txt&path=b.txt',
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a.txt&depth=1',
        '/v1/projects/prj_1/fs/list?folderId=fld_1&depth=1e3',
        '/v1/projects/prj_1/fs/list?folderId=..',
        '/v1/projects/prj_1/fs/list?folderId=fld_1&token=x',
        '/v1/projects/prj_1/fs/watch?folderId=fld_1&path=src',
        '/v1/projects/prj_1/fs/move?folderId=fld_1',
        '/v1/projects/prj_1/fs/search?folderId=fld_1',
        '/v1/projects/prj%201/fs/list?folderId=fld_1',
        '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=..%2Fx',
    ])('refuses a file target outside the finite policy %s', target => {
        expect(classifyBackendWorkspaceRoute('GET', target, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', target, 'sse')).toBeNull();
    });

    test.each([
        ['/v1/backend-worker', 'http'],
        ['/v1/commands', 'http'],
        ['/v1/interactive', 'http'],
        ['/v1/browser/control', 'websocket'],
        ['/v1/unknown', 'http'],
        ['/v1/health', 'websocket'],
        ['/v1/events', 'http'],
        ['/v1/terminals/term_1/stream', 'http'],
        ['/v1/events?token=secret', 'sse'],
        ['/v1/events?constructor=value', 'sse'],
        ['/v1/events?cursor=1&cursor=2', 'sse'],
        ['/v1/events?cursor=9007199254740992', 'sse'],
        ['/v1/events?projectId=', 'sse'],
        ['/v1/health?anything=1', 'http'],
        ['https://machine/v1/health', 'http'],
        ['/v1//health', 'http'],
        ['/v1/../v1/health', 'http'],
        ['/v1/%68ealth', 'http'],
        ['/v1/health#fragment', 'http'],
        ['/v1/health\\ignored', 'http'],
    ])('refuses unsupported identity or route %s', (target, transport) => {
        expect(classifyBackendWorkspaceRoute('GET', target, transport)).toBeNull();
    });

    test('refuses a write even when the path names a supported read', () => {
        expect(classifyBackendWorkspaceRoute('POST', '/v1/snapshot', 'http')).toBeNull();
    });

    test('bounds input before parsing', () => {
        expect(classifyBackendWorkspaceRoute('GET', `/v1/events?projectId=${'a'.repeat(4096)}`, 'sse')).toBeNull();
    });
});

describe('standard project operations', () => {
    test.each([
        ['GET', '/v1/projects/prj_1/fs/find?folderId=fld_1&query=app*.ts', 'fs-find'],
        ['GET', '/v1/projects/prj_1/fs/find?folderId=fld_1&workspaceId=wsp_1', 'fs-find'],
        ['POST', '/v1/projects/prj_1/fs/search', 'fs-search'],
        ['POST', '/v1/projects/prj_1/fs/folder', 'fs-folder'],
        ['POST', '/v1/projects/prj_1/fs/move', 'fs-move'],
        ['POST', '/v1/projects/prj_1/fs/copy', 'fs-copy'],
        ['POST', '/v1/projects/prj_1/fs/delete', 'fs-delete'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=src/a.ts', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=~', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=~%2FClowdy%2Fkey.p12', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=%2Ftmp%2Freport.pdf', 'path-resolve'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1&path=docs/a.png', 'path-image'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1&path=%2Ftmp%2Fshot.png', 'path-image'],
        ['GET', '/v1/projects/prj_1/snapshot', 'project-snapshot'],
        ['GET', '/v1/projects/prj_1/snapshot?omitTasks=1', 'project-snapshot'],
        ['GET', '/v1/projects/prj_1/snapshot?omitTasks=1&omitResults=1', 'project-snapshot'],
        ['GET', '/v1/runs/run_1/child-results', 'run-child-results'],
        ['GET', '/v1/projects/prj_1/worktrees', 'project-worktrees'],
        ['GET', '/v1/projects/prj_1/worktrees?fresh=1', 'project-worktrees'],
        ['GET', '/v1/projects/prj_1/docs?workspaceId=wsp_1', 'project-docs'],
        ['GET', '/v1/projects/prj_1/files?query=read&limit=40', 'project-files'],
        ['GET', '/v1/chats/cht_1/items?after=12', 'chat-items'],
        ['GET', '/v1/chats/cht_1/items?latest=1', 'chat-items'],
        ['GET', '/v1/runs/run_1/items?history=page&before=40', 'run-items'],
        ['GET', '/v1/runs/run_1/items?history=changes&cursor=3:17:x', 'run-items'],
        ['GET', '/v1/runs/run_1/items/itm_1/images/img_1', 'run-item-image'],
        ['GET', '/v1/projects/info', 'projects-info'],
        ['GET', '/v1/chats/cht_1/workspace', 'chat-workspace'],
        ['GET', '/v1/agents', 'agent-inventory'],
        ['GET', '/v1/agents/codex/models', 'agent-models'],
        ['GET', '/v1/projects/prj_1/git?folderId=fld_1', 'git-folder'],
        ['GET', '/v1/projects/prj_1/git/head?folderId=fld_1', 'git-head'],
        ['GET', '/v1/projects/prj_1/git/status?folderId=fld_1&workspaceId=wsp_1', 'git-status'],
        ['GET', '/v1/projects/prj_1/git/changes?folderId=fld_1&scope=commit%3Aabc1234', 'git-changes'],
        ['GET', '/v1/projects/prj_1/git/branches?folderId=fld_1', 'git-branches'],
        [
            'GET',
            '/v1/projects/prj_1/git/file?folderId=fld_1&scope=branch&path=new.ts&oldPath=old.ts&from=abc1234',
            'git-file',
        ],
        ['GET', '/v1/projects/prj_1/git/pull-request?folderId=fld_1', 'git-pull-request'],
        ['GET', '/v1/projects/prj_1/git/pull-request?folderId=fld_1&workspaceId=wsp_1', 'git-pull-request'],
        [
            'GET',
            '/v1/projects/prj_1/git/pull-request-title?url=https%3A%2F%2Fgithub.com%2Facme%2Fapp%2Fpull%2F1',
            'git-pull-request-title',
        ],
        [
            'GET',
            '/v1/projects/prj_1/git/pull-request-ci?url=https%3A%2F%2Fgithub.com%2Facme%2Fapp%2Fpull%2F1',
            'git-pull-request-ci',
        ],
        ['GET', '/v1/projects/prj_1/git/pull-requests?folderId=fld_1&branch=main', 'git-pull-requests'],
        ['GET', '/v1/projects/prj_1/git/pull-requests?folderId=fld_1&branch=main&view=badge', 'git-pull-requests'],
        ['GET', '/v1/projects/prj_1/chats/cht_1/pull-requests', 'chat-pull-requests-list'],
        ['POST', '/v1/projects/prj_1/chats/cht_1/pull-requests', 'chat-pull-requests-link'],
        [
            'DELETE',
            '/v1/projects/prj_1/chats/cht_1/pull-requests?url=https%3A%2F%2Fgithub.com%2Facme%2Fapp%2Fpull%2F1',
            'chat-pull-requests-unlink',
        ],
        ['GET', '/v1/projects/prj_1/chats/cht_1/outputs', 'chat-outputs-list'],
        ['DELETE', '/v1/projects/prj_1/chats/cht_1/outputs?id=cho_1', 'chat-outputs-remove'],
        ['GET', '/v1/projects/prj_1/chats/cht_1/ci', 'chat-ci-list'],
        ['GET', '/v1/projects/prj_1/git/viewed?folderId=fld_1&scope=uncommitted', 'git-viewed'],
    ])('classifies %s %s', (method, target, operation) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')).toEqual({
            operation,
            transport: 'http',
            method,
            target,
        });
    });

    test.each([
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=~%2FClowdy%2Fkey.p12', 'path-file'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=%2Ftmp%2Freport.pdf', 'path-file'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=docs%2Fa.txt', 'path-file'],
    ])('classifies owner-only %s %s', (method, target, operation) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')).toEqual({
            operation,
            transport: 'http',
            method,
            target,
            ownerOnly: true,
        });
    });

    test.each([
        ['GET', '/v1/projects/prj_1/fs/search'],
        ['POST', '/v1/projects/prj_1/fs/search?folderId=fld_1'],
        ['PUT', '/v1/projects/prj_1/fs/move'],
        ['POST', '/v1/projects/prj_1/fs/find?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/fs/find?query=a'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=%2Ftmp%2F..%2Fetc%2Fpasswd'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=~%2F..%2Fetc%2Fpasswd'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=..%2Fx'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=..%5C..%5CUsers%5Cvictim%5C.ssh%5Cid_ed25519'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=%5C%5Cattacker.example%5Cshare%5Cfile'],
        ['GET', '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=%2F%2Fattacker.example%2Fshare%2Ffile'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=..%2Fsecret.txt'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=%2Ftmp%2F..%2Fetc%2Fpasswd'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=~%2F..%2Fsecret'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=%2F%2Fattacker%2Fshare%2Fx.txt'],
        ['GET', '/v1/projects/prj_1/path/file?folderId=fld_1&path=%5C%5Cattacker%5Cshare%5Cx.txt'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1&path=..%2Fsecret.png'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1&path=%2Ftmp%2F..%2Fetc%2Fpasswd'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1&path=%2F%2Fattacker%2Fshare%2Fx.png'],
        ['GET', '/v1/projects/prj_1/path/image?folderId=fld_1&path=%5C%5Cattacker%5Cshare%5Cx.png'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=tmp%2Ftree'],
        ['GET', '/v1/projects/prj_1/worktrees?path=%2Ftmp%2Ftree'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/worktrees?workspaceId=wsp_1'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=%2Ftmp%2F..%2Fetc'],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=%2Ftmp%0Atree'],
        ['GET', '/v1/projects/prj_1/snapshot?omitTasks=0'],
        ['GET', '/v1/projects/prj_1/snapshot?omitTasks=true'],
        ['GET', '/v1/projects/prj_1/snapshot?includeTasks=0'],
        ['GET', '/v1/projects/prj_1/worktrees?fresh=0'],
        ['GET', '/v1/projects/prj_1/files?limit=1e3'],
        ['GET', '/v1/projects/prj_1/files?query=a%0Ab'],
        ['GET', '/v1/runs/run_1/items?history=all'],
        ['GET', '/v1/tasks/tsk_1/comments?cursor=a%20b'],
        ['GET', '/v1/projects/prj_1/git/status'],
        ['GET', '/v1/projects/prj_1/git/changes?folderId=fld_1&scope=everything'],
        ['GET', '/v1/projects/prj_1/git/file?folderId=fld_1&scope=all'],
        ['GET', '/v1/projects/prj_1/git/file?folderId=fld_1&path=a.ts&from=HEAD~1'],
        ['GET', '/v1/projects/prj_1/git/file?folderId=fld_1&path=..%2Fa.ts'],
        ['GET', '/v1/projects/prj_1/git/pull-request'],
        ['GET', '/v1/projects/prj_1/git/pull-request?folderId=fld_1&branch=main'],
        ['GET', '/v1/projects/prj_1/git/pull-request-title'],
        ['GET', '/v1/projects/prj_1/git/pull-request-ci'],
        ['GET', '/v1/projects/prj_1/git/pull-requests'],
        ['GET', '/v1/projects/prj_1/git/pull-requests?folderId=fld_1'],
        ['GET', '/v1/projects/prj_1/git/pull-requests?folderId=fld_1&branch='],
        ['GET', '/v1/projects/prj_1/git/pull-requests?folderId=fld_1&branch=main&view=other'],
        ['GET', '/v1/projects/prj_1/git/github-access'],
        ['GET', '/v1/projects/prj_1/git/commit'],
        ['POST', '/v1/projects/prj_1/git/commit?folderId=fld_1'],
        ['DELETE', '/v1/projects/prj_1/git/viewed?folderId=fld_1'],
        ['DELETE', '/v1/projects/prj_1/git/viewed?folderId=fld_1&path=..%2Fa'],
        ['DELETE', '/v1/projects/prj_1/chats/cht_1/pull-requests'],
        ['DELETE', '/v1/projects/prj_1/chats/cht_1/pull-requests?url='],
        ['GET', '/v1/git/gitlab/account'],
        ['GET', '/v1/git/gitlab/account?host='],
        ['GET', '/v1/projects/prj_1/folder-removal'],
        ['GET', '/v1/servers'],
        ['GET', '/v1/machines'],
        ['GET', '/v1/spaces'],
    ])('refuses %s %s', (method, target) => {
        for (const transport of ['http', 'sse', 'websocket'])
            expect(classifyBackendWorkspaceRoute(method, target, transport)).toBeNull();
    });

    test('keeps BACKEND_WORKSPACE_LIVE_OPERATIONS unique and properly sized for the control handshake', () => {
        expect(new Set(BACKEND_WORKSPACE_LIVE_OPERATIONS).size).toBe(BACKEND_WORKSPACE_LIVE_OPERATIONS.length);
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS.length).toBeLessThanOrEqual(256);
    });

    test('names how each operation carries its request and how long its answer may take to start', () => {
        expect(backendWorkspaceBody('fs-write')).toBe('bytes');
        expect(backendWorkspaceBody('fs-move')).toBe('json');
        expect(backendWorkspaceBody('fs-search')).toBe('json');
        expect(backendWorkspaceBody('fs-read')).toBe('none');
        expect(backendWorkspaceBody('git-status')).toBe('none');
        expect(backendWorkspaceDeadlineMs('fs-search')).toBeGreaterThan(60_000);
        expect(backendWorkspaceDeadlineMs('fs-read')).toBe(10_000);
        for (const uploadOp of ['project-attachments-upload', 'annotation-image-upload', 'fs-write'] as const) {
            expect(backendWorkspaceDeadlineMs(uploadOp)).toBeGreaterThanOrEqual(70_000);
        }
        expect(MAX_BACKEND_TUNNEL_UPLOAD_BYTES).toBe(MAX_ATTACHMENT_BYTES + 1024 * 1024);
        expect(MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES).toBe(3 * 1024 * 1024 + 1024 * 1024);
        expect(backendWorkspaceMaxBodyBytes('project-attachments-upload')).toBe(MAX_BACKEND_TUNNEL_UPLOAD_BYTES);
        expect(backendWorkspaceMaxBodyBytes('annotation-image-upload')).toBe(MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES);
        expect(backendWorkspaceMaxBodyBytes('fs-write')).toBe(MAX_BACKEND_WORKSPACE_WRITE_BYTES);
        expect(backendWorkspaceMaxBodyBytes('workspace-command')).toBe(MAX_BACKEND_WORKSPACE_JSON_BYTES);
    });
});

describe('remote file operation bodies', () => {
    const at = { folderId: 'fld_1' };
    test.each([
        ['fs-folder', { ...at, path: 'src/new' }],
        ['fs-move', { ...at, workspaceId: 'wsp_1', moves: [{ from: 'a.ts', to: 'b/a.ts' }], overwrite: true }],
        ['fs-copy', { ...at, copies: [{ from: 'a', to: 'a copy' }] }],
        ['fs-delete', { ...at, paths: ['old.txt', 'build'] }],
        ['fs-search', { ...at, query: 'needle', matchCase: true, wholeWord: false, exclude: ['dist/**'] }],
    ])('admits a legitimate %s body in canonical form', (operation, body) => {
        const canonical = parseBackendWorkspaceBody(operation as never, `  ${JSON.stringify(body)}\n`);
        expect(canonical).toBe(JSON.stringify(body));
    });

    test.each([
        ['fs-folder', { ...at, path: '' }],
        ['fs-folder', { ...at, path: '../outside' }],
        ['fs-folder', { path: 'a' }],
        ['fs-folder', { ...at, path: 'a', extra: 1 }],
        ['fs-move', { ...at, moves: [{ from: '/etc/passwd', to: 'a' }] }],
        ['fs-move', { ...at, moves: [{ from: 'a', to: 'b', mode: 'x' }] }],
        ['fs-copy', { ...at, copies: [{ from: 'a', to: 'C:/outside' }] }],
        ['fs-delete', { ...at, paths: [''] }],
        ['fs-delete', { ...at, paths: ['.git/..'] }],
        ['fs-delete', { ...at, paths: Array.from({ length: MAX_BACKEND_WORKSPACE_BATCH + 1 }, (_, i) => `f${i}`) }],
        ['fs-search', { ...at, query: '' }],
        ['fs-search', { ...at, query: 'x'.repeat(1001) }],
        ['fs-search', { ...at, query: 'a', exclude: ['a\u0000'] }],
        ['fs-search', { folderId: '..', query: 'a' }],
        ['fs-read', { ...at, path: 'a' }],
    ])('refuses %s body %j', (operation, body) => {
        expect(parseBackendWorkspaceBody(operation as never, JSON.stringify(body))).toBeNull();
    });

    test('refuses malformed JSON', () => {
        expect(parseBackendWorkspaceBody('fs-delete', '{"folderId":')).toBeNull();
        expect(parseBackendWorkspaceBody('fs-delete', '[]')).toBeNull();
    });
});

describe('capability negotiation', () => {
    test('a peer that names no operations speaks the base set', () => {
        expect(negotiateBackendWorkspaceOperations(undefined)).toEqual([...BACKEND_WORKSPACE_BASE_OPERATIONS]);
        expect(negotiateBackendWorkspaceOperations('all')).toEqual([...BACKEND_WORKSPACE_BASE_OPERATIONS]);
    });

    test('the shared set is the overlap in canonical order and ignores unknown names', () => {
        expect(negotiateBackendWorkspaceOperations([...BACKEND_WORKSPACE_LIVE_OPERATIONS].reverse())).toEqual([
            ...BACKEND_WORKSPACE_LIVE_OPERATIONS,
        ]);
        expect(negotiateBackendWorkspaceOperations(['fs-move', 'health', 'terminal-stream', 'future-op'])).toEqual([
            'health',
            'fs-move',
            'terminal-stream',
        ]);
    });

    test('the base set stays the first operations of the live set, unchanged', () => {
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS.slice(0, BACKEND_WORKSPACE_BASE_OPERATIONS.length)).toEqual([
            'health',
            'snapshot',
            'events',
            'fs-list',
            'fs-read',
            'fs-write',
            'fs-watch',
        ]);
    });
});

test('terminal management admits native terminal listing (with or without projectId) and validated terminal creation', () => {
    expect(classifyBackendWorkspaceRoute('GET', '/v1/terminals?projectId=p', 'http')?.operation).toBe('terminal-list');
    expect(classifyBackendWorkspaceRoute('GET', '/v1/terminals', 'http')?.operation).toBe('terminal-list');
    expect(classifyBackendWorkspaceRoute('DELETE', '/v1/terminals/t', 'http')?.operation).toBe('terminal-close');
    expect(classifyBackendWorkspaceRoute('GET', '/v1/terminals?extra=1', 'http')).toBeNull();
    expect(classifyBackendWorkspaceRoute('DELETE', '/v1/terminals/t?force=1', 'http')).toBeNull();
    const body = { projectId: 'p', folderId: 'f', cols: 80, rows: 24 };
    expect(JSON.parse(parseBackendWorkspaceBody('terminal-create', JSON.stringify(body))!)).toEqual(body);
    for (const extra of [{ command: 'sh' }, { path: '/tmp' }, { rows: 0 }, { cols: 80.5 }])
        expect(parseBackendWorkspaceBody('terminal-create', JSON.stringify({ ...body, ...extra }))).toBeNull();
    expect(negotiateBackendWorkspaceOperations(undefined)).not.toContain('terminal-create');
    expect(negotiateBackendWorkspaceOperations(['terminal-list', 'terminal-close'])).toEqual([
        'terminal-list',
        'terminal-close',
    ]);
});

describe('ordinary workspace command admission', () => {
    test('preserves request identity and native project validation shape', () => {
        const raw = '{"type":"project.add","requestId":"ordinary-123","name":"Example"}';
        expect(classifyBackendWorkspaceRoute('POST', '/v1/commands', 'http')?.operation).toBe('workspace-command');
        expect(JSON.parse(parseBackendWorkspaceBody('workspace-command', raw)!)).toEqual(JSON.parse(raw));
    });
    test('passes the round note and its files to the enrolled workspace daemon', () => {
        const command = {
            requestId: 'request-1',
            type: 'run.answerWithNote',
            runId: 'run_1',
            questionId: 'question_1',
            answer: 'Admins only',
            note: { text: 'Roll out to staging', attachmentIds: ['att_1'] },
        };
        expect(JSON.parse(parseBackendWorkspaceBody('workspace-command', JSON.stringify(command))!)).toEqual(command);
    });
    test.each([
        { type: 'task.update', taskId: 'task_1', assigneeUserId: 'another' },
        { type: 'project.delete', projectId: 'prj_1' },
    ])('refuses out of scope $type', command => {
        expect(
            parseBackendWorkspaceBody('workspace-command', JSON.stringify({ ...command, requestId: 'ordinary-123' }))
        ).toBeNull();
    });
    test('admits all settings.* commands and power, archive retention, database routes for owners only', () => {
        for (const cmd of [
            { requestId: 'set-delegation', type: 'settings.setDelegation', settings: { preferParentProvider: true } },
            { requestId: 'set-workflow-c', type: 'settings.setWorkflowConcurrency', value: 4 },
            { requestId: 'set-thread-lim', type: 'settings.setThreadLimit', key: 'maxThreadDepth', value: 4 },
            { requestId: 'set-run-lim', type: 'settings.setRunConcurrency', key: 'maxRuns', value: 12 },
            { requestId: 'set-branch-pfx', type: 'settings.setBranchPrefix', prefix: 'dev' },
            { requestId: 'set-memory-val', type: 'settings.setMemory', enabled: true },
            { requestId: 'set-wt-start-1', type: 'settings.setWorktreeStart', value: 'base' },
            { requestId: 'set-autopilot1', type: 'settings.setAutopilotProfiles', profiles: {} },
            { requestId: 'take-preferences', type: 'settings.takePreferences', autopilotProfiles: {} },
        ]) {
            const raw = JSON.stringify(cmd);
            expect(validateBackendWorkspaceJsonBody('workspace-command', raw, true)).toEqual({
                ok: true,
                canonical: raw,
            });
            expect(validateBackendWorkspaceJsonBody('workspace-command', raw, false)).toEqual({
                ok: false,
                reason: 'owner_only',
                message: 'Only the machine owner can run this command',
                requestId: cmd.requestId,
            });
        }
        expect(parseBackendWorkspaceBody('power-set', JSON.stringify({ sleepMode: 'always' }))).toBe(
            '{"sleepMode":"always"}'
        );
        expect(parseBackendWorkspaceBody('power-set', JSON.stringify({ sleepMode: 'invalid' }))).toBeNull();
        expect(parseBackendWorkspaceBody('archive-retention-set', JSON.stringify({ value: 14 }))).toBe('{"value":14}');
        expect(parseBackendWorkspaceBody('archive-retention-set', JSON.stringify({ value: 'never' }))).toBe(
            '{"value":"never"}'
        );
        expect(parseBackendWorkspaceBody('archive-retention-set', JSON.stringify({ value: 99 }))).toBeNull();
        expect(parseBackendWorkspaceBody('database-compact', '{}')).toBe('{}');
        expect(parseBackendWorkspaceBody('database-compact', '{"force":true}')).toBeNull();
    });
    test('admits project.add with backend for owners only and rejects unknown backend fields', () => {
        const linkedAdd = JSON.stringify({
            requestId: 'dr1-add-1',
            type: 'project.add',
            backend: { backendId: 'b_1', spaceId: 'spc_1' },
            name: 'Linked',
        });
        expect(validateBackendWorkspaceJsonBody('workspace-command', linkedAdd, true)).toEqual({
            ok: true,
            canonical: linkedAdd,
        });
        expect(validateBackendWorkspaceJsonBody('workspace-command', linkedAdd, false)).toEqual({
            ok: false,
            reason: 'owner_only',
            message: 'Only the machine owner can run this command',
            requestId: 'dr1-add-1',
        });
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({
                    requestId: 'dr1-add-bad',
                    type: 'project.add',
                    backend: { backendId: 'b_1', spaceId: 'spc_1', extra: true },
                    name: 'Linked',
                })
            )
        ).toBeNull();
    });
    test('asks revision 7 for the choices of a worktree removal and for a removal with an archive, and 2 for a plain one', () => {
        const chat = { chatId: 'cht_1' };
        const archive = { type: 'chat.setArchived', ...chat, archived: true };
        const remove = { type: 'chat.delete', ...chat };

        expect(WORKSPACE_CONTRACT_REVISION).toBe(13);
        expect(workspaceCommandRevision({ type: 'automation.cancel' })).toBe(13);
        expect(workspaceCommandRevision({ type: 'automation.retry' })).toBe(13);
        expect(getBackendWorkspaceOperation('sudo-requests').memberSince).toBe(12);
        expect(getBackendWorkspaceOperation('sudo-answer').memberSince).toBe(12);
        expect(
            validateBackendWorkspaceJsonBody(
                'sudo-answer',
                JSON.stringify({ allow: true, password: 'secret', remember: 'session' }),
                false
            ).ok
        ).toBe(true);
        expect(validateBackendWorkspaceJsonBody('sudo-answer', JSON.stringify({ allow: false }), false).ok).toBe(true);
        expect(
            validateBackendWorkspaceJsonBody(
                'sudo-answer',
                JSON.stringify({ allow: true, password: '', remember: 'once' }),
                false
            ).ok
        ).toBe(false);
        expect(workspaceCommandRevision({ type: 'chat.dismissCi', ...chat })).toBe(11);
        expect(workspaceCommandRevision({ type: 'settings.setRunConcurrency' })).toBe(10);
        expect(workspaceCommandRevision({ type: 'chat.retrySetup', ...chat })).toBe(8);
        expect(workspaceCommandRevision(remove)).toBe(0);
        expect(workspaceCommandRevision({ ...remove, removeWorkspace: true })).toBe(2);
        expect(workspaceCommandRevision({ ...remove, removeWorkspace: true, workspaceRemoval: {} })).toBe(7);
        expect(workspaceCommandRevision(archive)).toBe(0);
        expect(workspaceCommandRevision({ ...archive, removeWorkspace: true })).toBe(7);
        expect(workspaceCommandRevision({ ...archive, workspaceRemoval: { discard: true } })).toBe(7);
        expect(
            commandSchema.safeParse({
                requestId: 'r',
                ...remove,
                removeWorkspace: true,
                workspaceRemoval: { force: true },
            }).success
        ).toBe(false);
    });
    test('admits chat.compact, chat.promote, chat.delete with removeWorkspace, and owner-only project.updateFolder', () => {
        for (const cmd of [
            { requestId: 'dr2-compact', type: 'chat.compact', chatId: 'cht_1' },
            { requestId: 'dr4-delete', type: 'chat.delete', chatId: 'cht_1', removeWorkspace: true },
            {
                requestId: 'dr7-delete',
                type: 'chat.delete',
                chatId: 'cht_1',
                removeWorkspace: true,
                workspaceRemoval: { discard: true, deleteBranch: true, deleteOrigin: true },
            },
            {
                requestId: 'dr8-archive',
                type: 'chat.setArchived',
                chatId: 'cht_1',
                archived: true,
                removeWorkspace: true,
                workspaceRemoval: { deleteBranch: false },
            },
            { requestId: 'dr6-promote', type: 'chat.promote', chatId: 'cht_1' },
        ]) {
            expect(validateBackendWorkspaceJsonBody('workspace-command', JSON.stringify(cmd), false)).toEqual({
                ok: true,
                canonical: JSON.stringify(cmd),
            });
        }
        const updateFolder = JSON.stringify({
            requestId: 'dr5-folder',
            type: 'project.updateFolder',
            projectId: 'prj_1',
            folderId: 'fld_1',
            settings: { baseBranch: 'main', setup: { files: ['.env'], command: 'bun install' } },
        });
        expect(validateBackendWorkspaceJsonBody('workspace-command', updateFolder, true)).toEqual({
            ok: true,
            canonical: updateFolder,
        });
        expect(validateBackendWorkspaceJsonBody('workspace-command', updateFolder, false)).toEqual({
            ok: false,
            reason: 'owner_only',
            message: 'Only the machine owner can run this command',
            requestId: 'dr5-folder',
        });
        for (const bad of [
            {
                requestId: 'dr5-bad-setup',
                type: 'project.updateFolder',
                projectId: 'prj_1',
                folderId: 'fld_1',
                settings: { setup: { files: '.env' } },
            },
            {
                requestId: 'dr5-too-many-files',
                type: 'project.updateFolder',
                projectId: 'prj_1',
                folderId: 'fld_1',
                settings: { setup: { files: Array.from({ length: 257 }, (_, i) => `f${i}`) } },
            },
        ]) {
            expect(validateBackendWorkspaceJsonBody('workspace-command', JSON.stringify(bad), true)).toEqual({
                ok: false,
                reason: 'invalid',
                requestId: bad.requestId,
            });
        }
    });
    test('admits run.decide and extra query flags while blocking arbitrary query keys', () => {
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({
                    requestId: 'request-1',
                    type: 'run.decide',
                    runId: 'run_1',
                    approvalId: 'approval_1',
                    decision: 'allow_once',
                })
            )
        ).not.toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', '/v1/agents/codex/models?probe=1', 'http')?.operation).toBe(
            'agent-models'
        );
        expect(classifyBackendWorkspaceRoute('POST', '/v1/commands?target=elsewhere', 'http')).toBeNull();
    });
});

describe('local repository writes', () => {
    const place = { folderId: 'fld_1', workspaceId: 'wsp_1' };
    const sha = 'a'.repeat(40);
    test.each([
        ['POST', '/v1/projects/prj_1/git/viewed', 'git-viewed-set'],
        [
            'DELETE',
            '/v1/projects/prj_1/git/viewed?folderId=fld_1&scope=uncommitted&path=src%2Fa.ts',
            'git-viewed-clear',
        ],
        ['POST', '/v1/projects/prj_1/git/commit', 'git-commit'],
        ['POST', '/v1/projects/prj_1/git/discard', 'git-discard'],
        ['POST', '/v1/projects/prj_1/git/init', 'git-init'],
        ['POST', '/v1/projects/prj_1/git/switch', 'git-switch'],
        ['POST', '/v1/projects/prj_1/git/branch-create', 'git-branch-create'],
        ['POST', '/v1/projects/prj_1/git/branch-delete', 'git-branch-delete'],
        ['POST', '/v1/projects/prj_1/git/stash', 'git-stash'],
        [
            'GET',
            '/v1/projects/prj_1/worktrees?fresh=1&folderId=fld_1&path=%2Ftmp%2Ftree&workspaceId=wsp_1',
            'project-worktrees',
        ],
        ['GET', '/v1/projects/prj_1/worktrees?folderId=fld_1&path=C%3A%2Fwork%2Ftree', 'project-worktrees'],
    ])('classifies %s %s', (method, target, operation) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')?.operation).toBe(operation);
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(operation);
    });

    test.each([
        ['git-viewed-set', { ...place, scope: 'uncommitted', path: 'a.ts', revision: 'blob:1' }],
        [
            'git-commit',
            { ...place, paths: ['a.ts', 'src/b.ts', 'we\\ird.ts', 'tab\tname.ts'], message: 'feat: add a\n\nbody' },
        ],
        ['git-commit', { folderId: 'fld_1', paths: [], message: '', conclude: true }],
        ['git-discard', { ...place, paths: ['a.ts'] }],
        ['git-init', { folderId: 'fld_1' }],
        ['git-switch', { ...place, branch: 'feature/x', dirtyPolicy: 'carry' }],
        ['git-switch', { ...place, branch: 'feature/y', create: { start: 'default' } }],
        ['git-branch-create', { ...place, branch: 'feature/z', create: { start: 'current' } }],
        ['git-branch-delete', { ...place, action: 'preview', branch: 'old' }],
        ['git-branch-delete', { ...place, action: 'delete', branch: 'old', localCommit: sha, localUnmerged: true }],
        ['git-stash', { ...place, action: 'list' }],
        ['git-stash', { ...place, action: 'restore', branch: 'main', oid: sha }],
        ['git-stash', { ...place, action: 'file', branch: 'main', oid: sha, path: 'a.ts' }],
    ] as const)('admits the native %s body', (operation, body) => {
        expect(JSON.parse(parseBackendWorkspaceBody(operation, JSON.stringify(body))!)).toEqual(body);
        expect(backendWorkspaceBody(operation)).toBe('json');
    });

    test.each([
        ['git-viewed-set', { ...place, scope: 'everything', path: 'a.ts', revision: 'r' }],
        ['git-commit', { ...place, paths: ['../a.ts'], message: 'x' }],
        ['git-commit', { ...place, paths: ['/etc/passwd'], message: 'x' }],
        ['git-commit', { ...place, paths: ['a.ts'], message: 'x', amend: true }],
        ['git-commit', { ...place, paths: ['a.ts'], message: 'x'.repeat(10_001) }],
        ['git-discard', { ...place, paths: Array.from({ length: 51 }, (_, i) => `f${i}`) }],
        ['git-init', { folderId: 'fld_1', path: '/tmp' }],
        ['git-switch', { ...place, branch: '' }],
        ['git-switch', { ...place, branch: 'a\nb' }],
        ['git-switch', { ...place, branch: 'x', dirtyPolicy: 'discard' }],
        ['git-branch-create', { ...place, branch: 'x' }],
        ['git-branch-create', { ...place, branch: 'x', create: { start: 'origin/main' } }],
        ['git-stash', { ...place, action: 'push' }],
        ['git-stash', { ...place, action: 'restore', branch: 'main', oid: 'HEAD' }],
        ['git-stash', { ...place, action: 'list', command: 'gc' }],
        ['git-commit', { folderId: '../x', paths: ['a'], message: 'x' }],
    ] as const)('refuses the %s body %j', (operation, body) => {
        expect(parseBackendWorkspaceBody(operation, JSON.stringify(body))).toBeNull();
    });

    test('marks remote git-branch-delete options as ownerOnly mutations', () => {
        for (const body of [
            { ...place, action: 'preview', branch: 'old', remote: true },
            { ...place, action: 'delete', branch: 'old', originCommit: sha },
            { ...place, action: 'delete', branch: 'old', localCommit: sha, originUnmerged: true },
        ]) {
            const raw = parseBackendWorkspaceBody('git-branch-delete', JSON.stringify(body))!;
            expect(raw).not.toBeNull();
            expect(isOwnerOnlyWorkspaceMutation('git-branch-delete', raw)).toBe(true);
        }
        const localRaw = parseBackendWorkspaceBody(
            'git-branch-delete',
            JSON.stringify({ ...place, action: 'delete', branch: 'old', localCommit: sha })
        )!;
        expect(isOwnerOnlyWorkspaceMutation('git-branch-delete', localRaw)).toBe(false);
    });

    test('waits for local writes past the native timeout of a commit or a switch', () => {
        for (const op of ['git-commit', 'git-switch', 'git-stash', 'git-discard'] as const)
            expect(backendWorkspaceDeadlineMs(op)).toBeGreaterThan(120_000);
        expect(backendWorkspaceDeadlineMs('git-viewed-set')).toBe(75_000);
    });

    test('waits for a command longer than the 5 minute native worktree removal', () => {
        expect(backendWorkspaceDeadlineMs('workspace-command')).toBeGreaterThan(5 * 60_000);
    });

    test('admits worktree removal only with the exact confirmed chats when it disposes of chats', () => {
        const remove = {
            type: 'workspace.remove',
            requestId: 'remove-1',
            projectId: 'prj_1',
            folderId: 'fld_1',
            path: '/tmp/tree',
            deleteBranch: true,
            expectedBranch: { name: 'clowdy/x', commit: sha },
        };
        expect(parseBackendWorkspaceBody('workspace-command', JSON.stringify(remove))).not.toBeNull();
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({
                    ...remove,
                    expectedOrigin: { branch: 'clowdy/x', commit: sha, url: 'https://github.com/acme/repo.git' },
                    expectedContentPin: 'a'.repeat(64),
                })
            )
        ).not.toBeNull();
        expect(
            parseBackendWorkspaceBody('workspace-command', JSON.stringify({ ...remove, chatDisposition: 'archive' }))
        ).toBeNull();
        expect(
            parseBackendWorkspaceBody(
                'workspace-command',
                JSON.stringify({ ...remove, chatDisposition: 'delete', expectedChatIds: ['cht_1'] })
            )
        ).not.toBeNull();
    });
});

test('the remote Git operations of a place are open to members since revision 6, and the accounts stay with the owner', () => {
    const P = '/v1/projects/p1';
    const opened = [
        ...['fetch', 'pull', 'push', 'update', 'abort', 'merge', 'sync', 'message'].map(action => `${P}/git/${action}`),
        `${P}/git/pull-request/create`,
        `${P}/git/pull-request-ci/rerun`,
        `${P}/chats/c1/ci/rerun`,
    ];
    for (const target of opened) {
        expect(classifyBackendWorkspaceHttpRoute('POST', target)).toMatchObject({ target });
        expect(classifyBackendWorkspaceHttpRoute('POST', target)?.ownerOnly).toBeUndefined();
        expect(memberRequestRevision('POST', target)).toBe(6);
    }
    for (const target of ['/v1/git-auto-sync', '/v1/git-smart-mode', '/v1/pull-request-attribution']) {
        expect(memberRequestRevision('GET', target)).toBe(6);
        expect(classifyBackendWorkspaceHttpRoute('POST', target)?.ownerOnly).toBe(true);
    }
    for (const body of [
        { enabled: false },
        { autoUpdateInterval: '30m' },
        { enabled: true, autoUpdateInterval: '1h', migrate: true },
    ]) {
        expect(JSON.parse(parseBackendWorkspaceBody('git-smart-mode-set', JSON.stringify(body)) ?? 'null')).toEqual(
            body
        );
    }
    for (const bad of [{}, { migrate: true }, { autoUpdateInterval: '5m' }, { enabled: true, extra: 1 }]) {
        expect(parseBackendWorkspaceBody('git-smart-mode-set', JSON.stringify(bad))).toBeNull();
    }
    expect(classifyBackendWorkspaceHttpRoute('GET', '/v1/worktree-cleanup')?.ownerOnly).toBe(true);
    expect(classifyBackendWorkspaceHttpRoute('POST', '/v1/worktree-cleanup')?.ownerOnly).toBe(true);
    for (const delay of ['off', '1h', '12h', '1d', '3d', '7d']) {
        expect(
            JSON.parse(parseBackendWorkspaceBody('worktree-cleanup-set', JSON.stringify({ delay })) ?? 'null')
        ).toEqual({ delay });
    }
    for (const bad of [{}, { delay: '2h' }, { delay: '12h', extra: 1 }]) {
        expect(parseBackendWorkspaceBody('worktree-cleanup-set', JSON.stringify(bad))).toBeNull();
    }
    for (const [method, target] of [
        ['GET', `${P}/git/github-access?folderId=f1`],
        ['POST', `${P}/git/github-access`],
        ['POST', `${P}/git/publish`],
        ['POST', '/v1/git/clone'],
        ['GET', '/v1/git/clone-target'],
        ['GET', '/v1/github/app'],
    ] as const)
        expect(classifyBackendWorkspaceHttpRoute(method, target)?.ownerOnly).toBe(true);
    // Open to members from the start, or unknown: no revision to ask for.
    expect(memberRequestRevision('POST', `${P}/git/commit`)).toBe(0);
    expect(memberRequestRevision('POST', `${P}/git/nothing`)).toBe(0);
});

test('ownerOnly gate marks remote Git routes and privileged commands cleanly', () => {
    expect(
        classifyBackendWorkspaceRoute('GET', '/v1/projects/p1/git/github-access?folderId=f1', 'http')?.ownerOnly
    ).toBe(true);
    expect(
        classifyBackendWorkspaceRoute('GET', '/v1/projects/p1/git/github-access?folderId=f1&workspaceId=w1', 'http')
            ?.ownerOnly
    ).toBe(true);
    expect(classifyBackendWorkspaceRoute('GET', '/v1/git/github/account', 'http')?.ownerOnly).toBe(true);
    expect(classifyBackendWorkspaceRoute('GET', '/v1/git/gitlab/account?host=gitlab.com', 'http')?.ownerOnly).toBe(
        true
    );
    expect(classifyBackendWorkspaceRoute('GET', '/v1/projects/p1/folder-removal?folderId=f1', 'http')?.ownerOnly).toBe(
        true
    );
    expect(classifyBackendWorkspaceRoute('POST', '/v1/projects/p1/git/publish', 'http')?.ownerOnly).toBe(true);
    expect(classifyBackendWorkspaceRoute('POST', '/v1/projects/p1/git/commit', 'http')?.ownerOnly).toBeUndefined();
    expect(
        parseBackendWorkspaceBody(
            'chat-pull-requests-link',
            JSON.stringify({ url: 'https://github.com/acme/app/pull/1', branch: 'main' })
        )
    ).not.toBeNull();
    expect(parseBackendWorkspaceBody('mcp-probe', JSON.stringify({ id: 'linear', projectId: 'p1' }))).not.toBeNull();
    expect(
        parseBackendWorkspaceBody(
            'mcp-oauth-start',
            JSON.stringify({ id: 'linear', redirectUri: 'http://127.0.0.1:4321/callback' })
        )
    ).not.toBeNull();
    expect(
        parseBackendWorkspaceBody('mcp-oauth-finish', JSON.stringify({ state: 'st_1', code: 'code_1' }))
    ).not.toBeNull();
    expect(
        parseBackendWorkspaceBody(
            'mcp-oauth-finish',
            JSON.stringify({ state: 'st_1', code: 'code_1', continueRunId: 'run_1' })
        )
    ).not.toBeNull();
    expect(parseBackendWorkspaceBody('mcp-oauth-sign-out', JSON.stringify({ id: 'linear' }))).not.toBeNull();
    expect(backendWorkspaceDeadlineMs('mcp-probe')).toBe(75_000);
    expect(backendWorkspaceDeadlineMs('mcp-oauth-start')).toBe(75_000);
    expect(backendWorkspaceDeadlineMs('mcp-oauth-finish')).toBe(75_000);
    expect(parseBackendWorkspaceBody('chat-pull-requests-link', JSON.stringify({ url: '' }))).toBeNull();
    expect(
        parseBackendWorkspaceBody(
            'chat-pull-requests-link',
            JSON.stringify({ url: 'https://github.com/acme/app/pull/1', extra: true })
        )
    ).toBeNull();
    expect(parseBackendWorkspaceBody('mcp-probe', JSON.stringify({ id: 'linear', projectId: '../bad' }))).toBeNull();
    expect(parseBackendWorkspaceBody('mcp-probe', JSON.stringify({}))).toBeNull();
    expect(parseBackendWorkspaceBody('mcp-oauth-start', JSON.stringify({ id: 'linear' }))).toBeNull();
    expect(parseBackendWorkspaceBody('mcp-oauth-finish', JSON.stringify({ state: 'st_1', extra: 'nope' }))).toBeNull();
    expect(
        parseBackendWorkspaceBody('mcp-oauth-finish', JSON.stringify({ state: 'st_1', continueRunId: '../bad' }))
    ).toBeNull();
    expect(parseBackendWorkspaceBody('mcp-oauth-sign-out', JSON.stringify({ id: 'a'.repeat(201) }))).toBeNull();

    expect(isOwnerOnlyWorkspaceCommand(JSON.stringify({ requestId: '1', type: 'project.add', name: 'X' }))).toBe(true);
    expect(
        isOwnerOnlyWorkspaceCommand(JSON.stringify({ requestId: '2', type: 'project.reorder', projectIds: [] }))
    ).toBe(true);
    expect(
        isOwnerOnlyWorkspaceCommand(
            JSON.stringify({
                requestId: '3',
                type: 'run.decide',
                runId: 'r1',
                permissionId: 'p1',
                decision: 'allow_always',
            })
        )
    ).toBe(true);
    expect(
        isOwnerOnlyWorkspaceCommand(
            JSON.stringify({
                requestId: '4',
                type: 'run.decide',
                runId: 'r1',
                permissionId: 'p1',
                decision: 'allow_once',
            })
        )
    ).toBe(false);
    expect(
        isOwnerOnlyWorkspaceCommand(
            JSON.stringify({ requestId: '5', type: 'chat.create', projectId: 'p1', folderId: 'f1' })
        )
    ).toBe(false);
    expect(
        isOwnerOnlyWorkspaceCommand(
            JSON.stringify({ requestId: '6', type: 'agent.maintain', id: 'claude', action: 'install' })
        )
    ).toBe(true);
    expect(
        isOwnerOnlyWorkspaceCommand(
            JSON.stringify({
                requestId: '7',
                type: 'agent.add',
                id: 'other',
                name: 'Other',
                command: 'sh',
                args: [],
            })
        )
    ).toBe(true);
    expect(
        isOwnerOnlyWorkspaceCommand(JSON.stringify({ requestId: '8', type: 'mcp.setEnabled', id: 'm1', enabled: true }))
    ).toBe(true);
    expect(
        isOwnerOnlyWorkspaceCommand(
            JSON.stringify({ requestId: '9', type: 'skills.setEnabled', name: 'user:test', enabled: true })
        )
    ).toBe(true);
});

test('managed servers validate native projectId/folderId/name bodies strictly', () => {
    expect(classifyBackendWorkspaceRoute('GET', '/v1/servers?projectId=p1&folderId=f1', 'http')?.operation).toBe(
        'server-list'
    );
    const body = { projectId: 'p1', folderId: 'f1', name: 'web' };
    for (const op of ['server-start', 'server-stop'] as const) {
        expect(parseBackendWorkspaceBody(op, JSON.stringify(body))).not.toBeNull();
        for (const extra of [{ command: 'sh' }, { port: 3000 }, { url: 'http://localhost' }, { host: 'localhost' }])
            expect(parseBackendWorkspaceBody(op, JSON.stringify({ ...body, ...extra }))).toBeNull();
    }
    const input = { revision: 'a'.repeat(64), values: { branch: 'feature/search' } };
    const start = { ...body, input };
    expect(parseBackendWorkspaceBody('server-start', JSON.stringify(start))).not.toBeNull();
    expect(parseBackendWorkspaceBody('server-stop', JSON.stringify(start))).toBeNull();
});

describe('client state sync routes and bodies', () => {
    const emptyDoc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] };
    const attachment = { id: 'att_1', name: 'note.txt', mediaType: 'text/plain', size: 12 };
    const draftFile = { key: 'f1', name: 'note.txt', mediaType: 'text/plain', size: 12, attachment };

    test.each([
        ['PUT', '/v1/projects/prj_1/chat-read', 'chat-read-put'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=cht_1', 'composer-draft-put'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=question%3Acht_1%3Aqst_1%3Asub_1', 'composer-draft-put'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=question%3Acht_1%3Aqst_1%3A', 'composer-draft-put'],
        ['DELETE', '/v1/projects/prj_1/composer-drafts?key=question%3Acht_1%3Aqst_1', 'composer-draft-delete'],
        ['PUT', '/v1/projects/prj_1/new-chat-drafts/drf_1', 'new-chat-draft-put'],
        ['DELETE', '/v1/projects/prj_1/new-chat-drafts/drf_1', 'new-chat-draft-delete'],
        ['PUT', '/v1/projects/prj_1/ui-order', 'project-ui-order-put'],
        ['PUT', '/v1/projects/prj_1/worktree-names', 'project-worktree-names-put'],
    ] as const)('admits non-owner-only %s %s as %s', (method, target, operation) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')).toEqual({
            operation,
            transport: 'http',
            method,
            target,
        });
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(operation);
    });

    test('validates a worktree name update before it reaches the worker', () => {
        const route = 'project-worktree-names-put';
        const payload = {
            names: [{ keys: ['/worktrees/one', '/alias/one'], name: '' }, { keys: ['/worktrees/two'] }],
        };
        expect(JSON.parse(parseBackendWorkspaceBody(route, JSON.stringify(payload))!)).toEqual(payload);
        expect(parseBackendWorkspaceBody(route, JSON.stringify({ ...payload, import: true }))).toBeNull();
        expect(parseBackendWorkspaceBody(route, '{"names":[{"keys":[],"name":"Name"}]}')).toBeNull();
        expect(
            parseBackendWorkspaceBody(route, '{"names":[{"keys":["/other"],"name":"Name","projectId":"prj_2"}]}')
        ).toBeNull();
        expect(
            parseBackendWorkspaceBody(route, JSON.stringify({ names: [{ keys: ['/other'], name: 'a'.repeat(4097) }] }))
        ).toBeNull();
    });

    test.each([
        ['GET', '/v1/projects/prj_1/chat-read'],
        ['PUT', '/v1/projects/prj_1/composer-drafts'],
        ['DELETE', '/v1/projects/prj_1/composer-drafts'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=edit%3Acht_1%3Aitm_1'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=question%3Acht_1%3A'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=question%3Acht_1%3A%3Asub'],
        ['PUT', '/v1/projects/prj_1/composer-drafts?key=..%2Fbad'],
        ['PUT', '/v1/projects/prj_1/new-chat-drafts/bad%20id'],
        ['GET', '/v1/projects/prj_1/ui-order'],
    ] as const)('refuses invalid client state target %s %s', (method, target) => {
        expect(classifyBackendWorkspaceRoute(method, target, 'http')).toBeNull();
    });

    test('validates canonical JSON bodies and rejects malformed or oversized structures', () => {
        const readBody = {
            seedSince: 1000,
            seen: { cht_1: 'gen_1', 'reply:cht_1': 'gen_2', 'failure:cht_1': 'run_1:5', 'question:cht_1': 'run_1:9' },
        };
        expect(JSON.parse(parseBackendWorkspaceBody('chat-read-put', JSON.stringify(readBody))!)).toEqual(readBody);
        expect(parseBackendWorkspaceBody('chat-read-put', JSON.stringify({}))).toBeNull();
        expect(parseBackendWorkspaceBody('chat-read-put', JSON.stringify({ seen: { 'bad:key:1': 'g' } }))).toBeNull();

        const composerBody = {
            chatId: 'cht_1',
            doc: emptyDoc,
            files: [draftFile],
            reply: { role: 'assistant', text: 'Quoted', itemId: 'itm_1', chatId: 'cht_1' },
        };
        expect(JSON.parse(parseBackendWorkspaceBody('composer-draft-put', JSON.stringify(composerBody))!)).toEqual(
            composerBody
        );
        expect(
            parseBackendWorkspaceBody(
                'composer-draft-put',
                JSON.stringify({ ...composerBody, doc: { type: 'paragraph' } })
            )
        ).toBeNull();
        expect(
            parseBackendWorkspaceBody('composer-draft-put', JSON.stringify({ ...composerBody, extra: true }))
        ).toBeNull();

        // Deeply nested hostile composer doc must be rejected without overflowing the stack.
        let deep: Record<string, unknown> = { type: 'text', text: 'x' };
        for (let i = 0; i < 40; i++) deep = { type: 'blockquote', content: [deep] };
        expect(
            parseBackendWorkspaceBody(
                'composer-draft-put',
                JSON.stringify({ ...composerBody, doc: { type: 'doc', content: [deep] } })
            )
        ).toBeNull();

        const newDraftBody = {
            folderId: 'fld_1',
            workspace: { mode: 'new', base: 'main', branchName: 'feat' },
            doc: emptyDoc,
            files: [draftFile],
            attachments: [attachment],
            engine: 'codex',
            model: 'o3',
            effort: 'high',
            fast: true,
            taskId: 'tsk_1',
        };
        expect(JSON.parse(parseBackendWorkspaceBody('new-chat-draft-put', JSON.stringify(newDraftBody))!)).toEqual(
            newDraftBody
        );
        expect(
            parseBackendWorkspaceBody(
                'new-chat-draft-put',
                JSON.stringify({ ...newDraftBody, operation: { type: 'chat.create' } })
            )
        ).toBeNull();
        expect(
            parseBackendWorkspaceBody(
                'new-chat-draft-put',
                JSON.stringify({
                    ...newDraftBody,
                    attachments: [{ ...attachment, id: 'att\0bad' }],
                })
            )
        ).toBeNull();

        const orderBody = {
            worktreeOrder: ['@worktree:fld_1:%2Ftmp%2Frepo'],
            worktreeCreations: { '@worktree:fld_1:%2Ftmp%2Frepo': { time: 1700000000000, chatId: 'cht_1' } },
            worktreeMoves: ['@worktree:fld_1:%2Ftmp%2Frepo'],
            chatOrder: ['cht_1', 'cht_2'],
        };
        expect(JSON.parse(parseBackendWorkspaceBody('project-ui-order-put', JSON.stringify(orderBody))!)).toEqual(
            orderBody
        );
        expect(
            parseBackendWorkspaceBody('project-ui-order-put', JSON.stringify({ ...orderBody, collapsedFolders: [] }))
        ).toBeNull();
    });
});

test('server update status reads stay owner-only and accept only the status flag', () => {
    expect(classifyBackendWorkspaceRoute('GET', '/v1/server-update?status=1', 'http')).toMatchObject({
        operation: 'server-update-get',
        ownerOnly: true,
    });
    expect(classifyBackendWorkspaceRoute('GET', '/v1/server-update?status=0', 'http')).toBeNull();
});

test('server update apply accepts only a selected numeric version', () => {
    expect(parseBackendWorkspaceBody('server-update-apply', '{"version":42}')).toBe('{"version":42}');
    expect(
        parseBackendWorkspaceBody('server-update-apply', '{"version":42,"url":"https://example.com/package"}')
    ).toBeNull();
    expect(parseBackendWorkspaceBody('server-update-apply', '{"version":-1}')).toBeNull();
});

describe('declarative operation registry and failure envelope', () => {
    test('carries an explicit registered previous path for a relink and refuses unknown fields', () => {
        const attach = {
            backendId: 'backend',
            spaceId: 'space',
            spaceName: 'Space',
            folders: [{ id: 'folder', name: 'Folder', git: null, path: '/new', previousPath: '/old' }],
        };
        const parsed = parseBackendWorkspaceBody('space-folders-attach', JSON.stringify(attach));
        expect(JSON.parse(parsed ?? 'null')).toEqual(attach);
        expect(
            parseBackendWorkspaceBody('space-folders-attach', JSON.stringify({ ...attach, machineId: 'elsewhere' }))
        ).toBeNull();
    });

    test('derives live operations, git-history, body specs, and deadlines from one registry', () => {
        expect(BACKEND_WORKSPACE_OPERATIONS.map(spec => spec.operation)).toEqual([
            ...BACKEND_WORKSPACE_LIVE_OPERATIONS,
        ]);
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain('git-history');
        expect(backendWorkspaceDeadlineMs('git-history')).toBe(75_000);
        expect(getBackendWorkspaceOperation('git-history')).toMatchObject({
            operation: 'git-history',
            method: 'GET',
            transport: 'http',
            body: 'none',
            maxBodyBytes: 0,
            deadlineMs: 75_000,
            ownerOnly: false,
        });
        expect(classifyBackendWorkspaceHttpRoute('GET', '/v1/events?cursor=1')?.operation).toBe('events');
        expect(classifyBackendWorkspaceHttpRoute('GET', '/v1/health')?.operation).toBe('health');
        expect(classifyBackendWorkspaceHttpRoute('GET', '/v1/interactive')).toBeNull();
    });

    test('validates JSON body and owner-only predicate in one pass', () => {
        const ownerCmd = JSON.stringify({ requestId: 'req-owner-1', type: 'project.add', name: 'Space' });
        expect(validateBackendWorkspaceJsonBody('workspace-command', ownerCmd, true)).toEqual({
            ok: true,
            canonical: ownerCmd,
        });
        expect(validateBackendWorkspaceJsonBody('workspace-command', ownerCmd, false)).toEqual({
            ok: false,
            reason: 'owner_only',
            message: 'Only the machine owner can run this command',
            requestId: 'req-owner-1',
        });
        expect(validateBackendWorkspaceJsonBody('workspace-command', '{bad', false)).toEqual({
            ok: false,
            reason: 'invalid',
        });

        const localCmd = JSON.stringify({ requestId: 'req-local-1', type: 'project.delete', projectId: 'prj_1' });
        expect(validateBackendWorkspaceJsonBody('workspace-command', localCmd, true)).toEqual({
            ok: false,
            reason: 'local_only',
            message: BACKEND_WORKSPACE_COMMAND_POLICY['project.delete'].reason,
            requestId: 'req-local-1',
        });

        const unknownCmd = JSON.stringify({ requestId: 'req-unknown-1', type: 'future.command' });
        expect(validateBackendWorkspaceJsonBody('workspace-command', unknownCmd, true)).toEqual({
            ok: false,
            reason: 'invalid',
            requestId: 'req-unknown-1',
        });

        const remoteDelete = JSON.stringify({ folderId: 'fld_1', action: 'preview', branch: 'old', remote: true });
        expect(validateBackendWorkspaceJsonBody('git-branch-delete', remoteDelete, false)).toEqual({
            ok: false,
            reason: 'owner_only',
            message: 'Only the machine owner can run this command',
        });
        expect(validateBackendWorkspaceJsonBody('git-branch-delete', remoteDelete, true)).toEqual({
            ok: true,
            canonical: remoteDelete,
        });
    });

    test('covers every CommandType exhaustively in BACKEND_WORKSPACE_COMMAND_POLICY', () => {
        const schemaTypes = commandSchema.options.map(option => option.shape.type.value).sort();
        const policyTypes = Object.keys(BACKEND_WORKSPACE_COMMAND_POLICY).sort();
        expect(policyTypes).toEqual(schemaTypes);
        for (const [type, policy] of Object.entries(BACKEND_WORKSPACE_COMMAND_POLICY)) {
            if (policy.access === 'local-only') {
                expect(policy.reason.trim().length).toBeGreaterThan(0);
                expect(BACKEND_WORKSPACE_COMMAND_TYPES).not.toContain(type);
            } else {
                expect(BACKEND_WORKSPACE_COMMAND_TYPES).toContain(type);
            }
        }
        expect(
            isOwnerOnlyWorkspaceCommand(
                JSON.stringify({ requestId: 'req-upd-1', type: 'project.update', projectId: 'prj_1', name: 'Renamed' })
            )
        ).toBe(true);
    });

    test('builds consistent daemonFailureEnvelope payloads', () => {
        expect(daemonFailureEnvelope('unavailable', 'Offline')).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Offline' },
        });
        expect(
            daemonFailureEnvelope(
                'invalid',
                'Bad input',
                { key: 'daemon_test', values: { field: 'name' } },
                { field: 'name' },
                'req_1'
            )
        ).toEqual({
            ok: false,
            requestId: 'req_1',
            error: {
                code: 'invalid',
                message: 'Bad input',
                messageDescriptor: { key: 'daemon_test', values: { field: 'name' } },
                details: { field: 'name' },
            },
        });
    });

    test('enforces UTF-8 byte length rather than UTF-16 code-unit length on JSON bodies', () => {
        // 350,000 CJK characters = 350,000 UTF-16 units (< 1 MiB) but 1,050,000 UTF-8 bytes (> 1 MiB).
        const oversizedMultiByte = JSON.stringify({ note: '漢'.repeat(350_000) });
        expect(oversizedMultiByte.length).toBeLessThan(MAX_BACKEND_WORKSPACE_JSON_BYTES);
        expect(new TextEncoder().encode(oversizedMultiByte).byteLength).toBeGreaterThan(
            MAX_BACKEND_WORKSPACE_JSON_BYTES
        );
        expect(parseBackendWorkspaceBody('annotation-draft-state-put', oversizedMultiByte)).toBeNull();
        expect(validateBackendWorkspaceJsonBody('annotation-draft-state-put', oversizedMultiByte, true)).toEqual({
            ok: false,
            reason: 'invalid',
        });

        const fittingMultiByte = JSON.stringify({ note: '漢'.repeat(100_000) });
        expect(new TextEncoder().encode(fittingMultiByte).byteLength).toBeLessThan(MAX_BACKEND_WORKSPACE_JSON_BYTES);
        expect(parseBackendWorkspaceBody('annotation-draft-state-put', fittingMultiByte)).toBe(fittingMultiByte);
    });
});

describe('supportsWorkspace', () => {
    const coreOps = ['health', 'snapshot', 'interactive', 'workspace-command'];

    test.each([
        undefined,
        null,
        false,
        true,
        42,
        'ok',
        [],
        {},
        { ok: false },
        { ok: false, protocol: PROTOCOL_VERSION },
        { ok: true, protocol: PROTOCOL_VERSION + 1 },
        { protocol: PROTOCOL_VERSION + 1 },
        { workspace: { operations: coreOps, revision: WORKSPACE_CONTRACT_REVISION } },
        { ok: true, workspace: null },
        { ok: true, workspace: { operations: coreOps, revision: 0 } },
        { ok: true, protocol: PROTOCOL_VERSION, workspace: { operations: ['health', 'snapshot'], revision: 1 } },
    ])('fails closed for invalid or incompatible health payload %j', health => {
        expect(supportsWorkspace(health)).toBe(false);
    });

    test.each([
        { ok: true },
        { protocol: PROTOCOL_VERSION },
        { ok: true, protocol: PROTOCOL_VERSION },
        {
            ok: true,
            protocol: PROTOCOL_VERSION,
            workspace: { operations: coreOps, revision: WORKSPACE_CONTRACT_REVISION },
        },
        { ok: true, workspace: { operations: [...coreOps, 'path-resolve'], revision: WORKSPACE_CONTRACT_REVISION } },
    ])('accepts valid health payload %j', health => {
        expect(supportsWorkspace(health)).toBe(true);
    });

    test('still works with a device of revision 1', () => {
        expect(supportsWorkspace({ ok: true, workspace: { operations: coreOps, revision: 1 } })).toBe(true);
    });

    test('checks extra required operations against advertised workspace capabilities', () => {
        const health = {
            ok: true,
            protocol: PROTOCOL_VERSION,
            workspace: { operations: coreOps, revision: WORKSPACE_CONTRACT_REVISION },
        };
        expect(supportsWorkspace(health, ['path-resolve'])).toBe(false);
        expect(
            supportsWorkspace(
                {
                    ...health,
                    workspace: { operations: [...coreOps, 'path-resolve'], revision: WORKSPACE_CONTRACT_REVISION },
                },
                ['path-resolve']
            )
        ).toBe(true);
    });
});
