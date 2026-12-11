import { describe, expect, test } from 'vitest';

import { classifyBackendWorkspaceRoute } from './backendWorkspace';

describe('workspace route boundary', () => {
    test.each([
        ['/v1/health', 'http', 'health'],
        ['/v1/snapshot', 'http', 'snapshot'],
        ['/v1/events?cursor=42&projectId=prj_1', 'sse', 'events'],
        ['/v1/terminals/term_1/stream', 'websocket', 'terminal-stream'],
    ])('classifies the supported daemon target %s', (target, transport, operation) => {
        expect(classifyBackendWorkspaceRoute('GET', target, transport)).toEqual({ operation, transport, target });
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
