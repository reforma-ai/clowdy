import { describe, expect, test } from 'vitest';

import { classifyBackendWorkspaceHttpRoute, validateBackendWorkspaceJsonBody } from './backendWorkspace';
import { isSlowRead } from './interactive';
import { DEVICE_TOOL_IDS } from './tools';

describe('device tools protocol contract', () => {
    test('classifies all three routes as ownerOnly', () => {
        expect(classifyBackendWorkspaceHttpRoute('GET', '/v1/tools')).toEqual({
            operation: 'tools-get',
            transport: 'http',
            method: 'GET',
            target: '/v1/tools',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceHttpRoute('POST', '/v1/tools/install')).toEqual({
            operation: 'tools-install',
            transport: 'http',
            method: 'POST',
            target: '/v1/tools/install',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceHttpRoute('POST', '/v1/tools/ignore')).toEqual({
            operation: 'tools-ignore',
            transport: 'http',
            method: 'POST',
            target: '/v1/tools/ignore',
            ownerOnly: true,
        });
    });

    test('validates strict tool install and ignore request bodies', () => {
        for (const id of DEVICE_TOOL_IDS) {
            expect(validateBackendWorkspaceJsonBody('tools-install', JSON.stringify({ tool: id }), true)).toEqual({
                ok: true,
                canonical: JSON.stringify({ tool: id }),
            });
        }

        const accepted = JSON.stringify({ tool: 'android', licenseAccepted: true });
        expect(validateBackendWorkspaceJsonBody('tools-install', accepted, true)).toEqual({
            ok: true,
            canonical: accepted,
        });
        expect(validateBackendWorkspaceJsonBody('tools-install', JSON.stringify({ tool: 'unknown' }), true)).toEqual({
            ok: false,
            reason: 'invalid',
        });
        expect(
            validateBackendWorkspaceJsonBody('tools-install', JSON.stringify({ tool: 'bun', extra: 1 }), true)
        ).toEqual({
            ok: false,
            reason: 'invalid',
        });
        expect(
            validateBackendWorkspaceJsonBody('tools-ignore', JSON.stringify({ tool: 'docker', ignored: true }), true)
        ).toEqual({
            ok: true,
            canonical: JSON.stringify({ tool: 'docker', ignored: true }),
        });
        expect(
            validateBackendWorkspaceJsonBody('tools-ignore', JSON.stringify({ tool: 'docker', ignored: 'yes' }), true)
        ).toEqual({
            ok: false,
            reason: 'invalid',
        });
    });

    test('marks GET /v1/tools as a slow background read', () => {
        expect(isSlowRead('GET', '/v1/tools')).toBe(true);
        expect(isSlowRead('POST', '/v1/tools/install')).toBe(false);
    });
});
