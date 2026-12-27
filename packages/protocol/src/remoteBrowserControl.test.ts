import { describe, expect, test } from 'vitest';

import {
    BACKEND_WORKSPACE_BASE_OPERATIONS,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    classifyBackendWorkspaceHttpRoute,
    classifyBackendWorkspaceRoute,
    getBackendWorkspaceOperation,
    negotiateBackendWorkspaceOperations,
} from './backendWorkspace';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, browserActionRequestSchema } from './browser';
import {
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_CONTROL_PATH,
    remoteBrowserControlDesktopMessageSchema,
    remoteBrowserControlRequestSchema,
    remoteBrowserPlaceKey,
} from './remoteBrowserControl';

describe('remoteBrowserControl protocol', () => {
    test('classifies remote-browser-control as owner-only, desktop-only websocket and keeps local /v1/browser/control excluded', () => {
        const route = classifyBackendWorkspaceRoute('GET', REMOTE_BROWSER_CONTROL_PATH, 'websocket');
        expect(route).toEqual({
            operation: REMOTE_BROWSER_CONTROL_OPERATION,
            method: 'GET',
            target: REMOTE_BROWSER_CONTROL_PATH,
            transport: 'websocket',
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceHttpRoute('GET', REMOTE_BROWSER_CONTROL_PATH)).toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', `${REMOTE_BROWSER_CONTROL_PATH}?foo=1`, 'websocket')).toBeNull();
        expect(classifyBackendWorkspaceRoute('GET', '/v1/browser/control', 'websocket')).toBeNull();

        const spec = getBackendWorkspaceOperation(REMOTE_BROWSER_CONTROL_OPERATION);
        expect(spec.ownerOnly).toBe(true);
        expect(spec.desktopOnly).toBe(true);
        expect(spec.transport).toBe('websocket');
        expect(BACKEND_WORKSPACE_BASE_OPERATIONS).not.toContain(REMOTE_BROWSER_CONTROL_OPERATION);
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(REMOTE_BROWSER_CONTROL_OPERATION);
        expect(negotiateBackendWorkspaceOperations(['health'])).not.toContain(REMOTE_BROWSER_CONTROL_OPERATION);
        expect(negotiateBackendWorkspaceOperations(['health', REMOTE_BROWSER_CONTROL_OPERATION])).toContain(
            REMOTE_BROWSER_CONTROL_OPERATION
        );
    });

    test('requires trusted remote place on action requests while preserving local browserActionRequestSchema and rejecting host computer-use', () => {
        const baseAction = {
            type: 'action' as const,
            actionId: 'act_1',
            leaseId: 'lse_1',
            runId: 'run_1',
            chatId: 'cht_1',
            spaceId: 'prj_1',
            action: { type: 'open' as const, url: 'https://example.test/' },
        };

        // Shared local schema stays unchanged (no place field).
        expect(browserActionRequestSchema.safeParse(baseAction).success).toBe(true);
        expect(browserActionRequestSchema.safeParse({ ...baseAction, place: { folderId: 'fld_1' } }).success).toBe(
            false
        );

        // Remote action schema requires strict registered place ({ folderId, workspaceId? }).
        expect(remoteBrowserControlRequestSchema.safeParse(baseAction).success).toBe(false);
        expect(
            remoteBrowserControlRequestSchema.safeParse({ ...baseAction, place: { folderId: 'fld_1' } }).success
        ).toBe(true);
        expect(
            remoteBrowserControlRequestSchema.safeParse({
                ...baseAction,
                place: { folderId: 'fld_1', workspaceId: 'wsp_1' },
            }).success
        ).toBe(true);
        expect(
            remoteBrowserControlRequestSchema.safeParse({
                ...baseAction,
                place: { folderId: 'fld_1', extra: 'nope' },
            }).success
        ).toBe(false);
        expect(
            remoteBrowserControlRequestSchema.safeParse({
                ...baseAction,
                place: { folderId: '../escape' },
            }).success
        ).toBe(false);

        expect(remoteBrowserPlaceKey('prj_1', { folderId: 'fld_1' })).not.toBe(
            remoteBrowserPlaceKey('prj_1', { folderId: 'fld_1', workspaceId: 'wsp_1' })
        );

        expect(remoteBrowserControlRequestSchema.safeParse({ type: 'end', leaseId: 'lse_1' }).success).toBe(true);
        expect(
            remoteBrowserControlRequestSchema.safeParse({ type: 'activity', leaseId: 'lse_1', callTitle: 'Open' })
                .success
        ).toBe(true);

        // Host computer-use and browser_tabs piggybacking over native-computer are strictly refused.
        for (const forbidden of [
            {
                type: 'native-computer',
                actionId: 'act_2',
                runId: 'run_1',
                chatId: 'cht_1',
                name: 'click',
                arguments: '{}',
            },
            {
                type: 'native-computer',
                actionId: 'act_3',
                runId: 'run_1',
                chatId: 'cht_1',
                name: 'browser_tabs',
                arguments: '{"spaceId":"prj_1"}',
            },
            { type: 'native-computer-cancel', actionId: 'act_2' },
        ]) {
            expect(remoteBrowserControlRequestSchema.safeParse(forbidden).success).toBe(false);
        }
    });

    test('admits browser hello/result/state desktop messages and rejects native-computer-result', () => {
        expect(
            remoteBrowserControlDesktopMessageSchema.safeParse({
                type: 'hello',
                version: BROWSER_CONTRACT_VERSION + 1,
                actions: [...BROWSER_ACTION_TYPES],
                futureField: true,
            }).success
        ).toBe(true);
        expect(
            remoteBrowserControlDesktopMessageSchema.safeParse({
                type: 'result',
                leaseId: 'lse_1',
                actionId: 'act_1',
                result: { url: 'https://example.test/', title: 'Example', generation: 1 },
            }).success
        ).toBe(true);
        expect(
            remoteBrowserControlDesktopMessageSchema.safeParse({
                type: 'state',
                leaseId: 'lse_1',
                state: 'paused',
            }).success
        ).toBe(true);
        expect(
            remoteBrowserControlDesktopMessageSchema.safeParse({
                type: 'native-computer-result',
                actionId: 'act_2',
                result: 'ok',
            }).success
        ).toBe(false);
    });
});
