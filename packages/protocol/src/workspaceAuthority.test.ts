import { describe, expect, it } from 'vitest';

import {
    EXECUTION_GRANT_DEFAULT_TTL_MS,
    EXECUTION_GRANT_MAX_TTL_MS,
    EXECUTION_GRANT_MIN_TTL_MS,
    isExecutionGrantSpaceId,
    isOpaqueClientId,
    negotiateExecutionGrantVersion,
    resolveExecutionGrantTtlMs,
    WORKSPACE_EXECUTION_GRANT_VERSION,
} from './workspaceAuthority';

describe('workspace execution grant protocol helpers', () => {
    it('negotiates execution grant version fail-closed for legacy or invalid peers', () => {
        expect(negotiateExecutionGrantVersion(WORKSPACE_EXECUTION_GRANT_VERSION)).toBe(
            WORKSPACE_EXECUTION_GRANT_VERSION
        );
        expect(negotiateExecutionGrantVersion(WORKSPACE_EXECUTION_GRANT_VERSION + 5)).toBe(
            WORKSPACE_EXECUTION_GRANT_VERSION
        );
        for (const bad of [undefined, null, 0, -1, 1.5, '1', true, {}, []]) {
            expect(negotiateExecutionGrantVersion(bad)).toBe(0);
        }
    });

    it('accepts only server-derived opaque cli_<32-hex> client IDs', () => {
        expect(isOpaqueClientId('cli_0123456789abcdef0123456789abcdef')).toBe(true);
        for (const bad of [
            '',
            'desktop:cred_123',
            'browser:sess_123',
            'cli_0123456789ABCDEF0123456789ABCDEF',
            'cli_short',
            'cli_0123456789abcdef0123456789abcdef00',
            123,
            null,
        ]) {
            expect(isOpaqueClientId(bad)).toBe(false);
        }
    });

    it('validates Space IDs and clamps execution grant TTLs safely', () => {
        expect(isExecutionGrantSpaceId('spc_01ABC-123')).toBe(true);
        for (const bad of ['', '../etc', 'space id', 'a\nb', 'a'.repeat(201), null]) {
            expect(isExecutionGrantSpaceId(bad)).toBe(false);
        }

        expect(resolveExecutionGrantTtlMs(undefined)).toBe(EXECUTION_GRANT_DEFAULT_TTL_MS);
        expect(resolveExecutionGrantTtlMs(100)).toBe(EXECUTION_GRANT_MIN_TTL_MS);
        expect(resolveExecutionGrantTtlMs(EXECUTION_GRANT_MAX_TTL_MS * 10)).toBe(EXECUTION_GRANT_MAX_TTL_MS);
        expect(resolveExecutionGrantTtlMs(60_000)).toBe(60_000);
        for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, '60000', null]) {
            expect(resolveExecutionGrantTtlMs(bad)).toBeNull();
        }
    });
});
