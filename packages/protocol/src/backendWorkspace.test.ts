import { describe, expect, test } from 'vitest';

import { classifyBackendWorkspaceRoute } from './backendWorkspace';

describe('workspace route boundary', () => {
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
        '/v1/projects/prj_1/fs/file?folderId=fld_1&path=a%5Cb',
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
        '/v1/projects/prj_1/path/resolve?folderId=fld_1&path=~',
    ])('refuses a file target outside the finite policy %s', target => {
        expect(classifyBackendWorkspaceRoute('GET', target, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', target, 'sse')).toBeNull();
    });

    test.each([
        ['/v1/backend-worker', 'http'],
        ['/v1/commands', 'http'],
        ['/v1/interactive', 'websocket'],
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
