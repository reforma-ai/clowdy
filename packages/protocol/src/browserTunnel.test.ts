import { describe, expect, test } from 'vitest';

import {
    BACKEND_WORKSPACE_BASE_OPERATIONS,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    classifyBackendWorkspaceRoute,
    getBackendWorkspaceOperation,
    negotiateBackendWorkspaceOperations,
} from './backendWorkspace';
import {
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BROWSER_TUNNEL_OPERATION,
    BROWSER_TUNNEL_PATH,
    BROWSER_TUNNEL_VERSION,
    BrowserTunnelErrorCode,
    type BrowserTunnelFrame,
    BrowserTunnelFrameType,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
    isValidBrowserTunnelHost,
    isValidBrowserTunnelPort,
} from './browserTunnel';

describe('browser tunnel protocol & wire framing', () => {
    test('registers browser-tunnel as an opt-in owner-only desktop-only websocket operation with no query params', () => {
        const route = classifyBackendWorkspaceRoute('GET', BROWSER_TUNNEL_PATH, 'websocket');
        expect(route).toEqual({
            operation: BROWSER_TUNNEL_OPERATION,
            transport: 'websocket',
            method: 'GET',
            target: BROWSER_TUNNEL_PATH,
            ownerOnly: true,
        });
        expect(classifyBackendWorkspaceRoute('GET', BROWSER_TUNNEL_PATH, 'http')).toBeNull();
        expect(classifyBackendWorkspaceRoute('POST', BROWSER_TUNNEL_PATH, 'websocket')).toBeNull();
        expect(
            classifyBackendWorkspaceRoute('GET', `${BROWSER_TUNNEL_PATH}?host=localhost&port=80`, 'websocket')
        ).toBeNull();

        const spec = getBackendWorkspaceOperation(BROWSER_TUNNEL_OPERATION);
        expect(spec.ownerOnly).toBe(true);
        expect(spec.desktopOnly).toBe(true);
        expect(spec.base).toBe(false);
        expect(BACKEND_WORKSPACE_BASE_OPERATIONS).not.toContain(BROWSER_TUNNEL_OPERATION);
        expect(BACKEND_WORKSPACE_LIVE_OPERATIONS).toContain(BROWSER_TUNNEL_OPERATION);

        // Mixed-version negotiation: legacy worker omitting browser-tunnel negotiates cleanly without it.
        expect(negotiateBackendWorkspaceOperations(['health', 'snapshot', 'interactive'])).not.toContain(
            BROWSER_TUNNEL_OPERATION
        );
        expect(negotiateBackendWorkspaceOperations(['health', BROWSER_TUNNEL_OPERATION])).toContain(
            BROWSER_TUNNEL_OPERATION
        );
    });

    test('round-trips every valid frame type', () => {
        const samples: BrowserTunnelFrame[] = [
            { type: 'open', flowId: 1, host: 'localhost', port: 3000 },
            { type: 'open', flowId: 2, host: '127.0.0.1', port: 8080 },
            { type: 'open', flowId: 3, host: '::1', port: 443 },
            { type: 'open', flowId: 4, host: 'remote-service.internal.', port: 65535 },
            { type: 'open-ok', flowId: 1, window: BROWSER_TUNNEL_FLOW_WINDOW },
            { type: 'open-err', flowId: 2, code: BrowserTunnelErrorCode.Denied, message: 'Protected listener' },
            { type: 'data', flowId: 3, data: new Uint8Array([0, 1, 2, 255]) },
            { type: 'credit', flowId: 3, bytes: 32768 },
            { type: 'eof', flowId: 3 },
            { type: 'rst', flowId: 4, code: BrowserTunnelErrorCode.Cancelled },
        ];
        for (const sample of samples) {
            const wire = encodeBrowserTunnelFrame(sample);
            const decoded = decodeBrowserTunnelFrame(wire);
            expect(decoded).toEqual(sample);
        }
    });

    test('rejects malformed frames, unknown versions, zero flowId, oversized chunks, and trailing bytes', () => {
        expect(decodeBrowserTunnelFrame(new Uint8Array(0))).toBeNull();
        expect(decodeBrowserTunnelFrame(new Uint8Array(5))).toBeNull();

        // Wrong version.
        const eof = encodeBrowserTunnelFrame({ type: 'eof', flowId: 1 });
        eof[0] = BROWSER_TUNNEL_VERSION + 1;
        expect(decodeBrowserTunnelFrame(eof)).toBeNull();

        // flowId === 0.
        const zeroFlow = encodeBrowserTunnelFrame({ type: 'eof', flowId: 1 });
        zeroFlow.set([0, 0, 0, 0], 2);
        expect(decodeBrowserTunnelFrame(zeroFlow)).toBeNull();

        // Trailing bytes on EOF.
        const trailing = new Uint8Array(7);
        trailing.set(encodeBrowserTunnelFrame({ type: 'eof', flowId: 1 }));
        expect(decodeBrowserTunnelFrame(trailing)).toBeNull();

        // Empty DATA frame.
        const emptyData = new Uint8Array([BROWSER_TUNNEL_VERSION, BrowserTunnelFrameType.Data, 0, 0, 0, 1]);
        expect(decodeBrowserTunnelFrame(emptyData)).toBeNull();

        // Oversized DATA frame.
        const huge = new Uint8Array(6 + BROWSER_TUNNEL_MAX_DATA_BYTES + 1);
        huge[0] = BROWSER_TUNNEL_VERSION;
        huge[1] = BrowserTunnelFrameType.Data;
        huge[5] = 1;
        expect(decodeBrowserTunnelFrame(huge)).toBeNull();

        // Credit overflow / zero credit.
        const zeroCredit = encodeBrowserTunnelFrame({ type: 'credit', flowId: 1, bytes: 1 });
        new DataView(zeroCredit.buffer).setUint32(6, 0);
        expect(decodeBrowserTunnelFrame(zeroCredit)).toBeNull();
        new DataView(zeroCredit.buffer).setUint32(6, BROWSER_TUNNEL_FLOW_WINDOW + 1);
        expect(decodeBrowserTunnelFrame(zeroCredit)).toBeNull();

        // Invalid UTF-8 in OPEN host.
        const badUtf8 = new Uint8Array([
            BROWSER_TUNNEL_VERSION,
            BrowserTunnelFrameType.Open,
            0,
            0,
            0,
            1,
            0,
            80,
            0,
            2,
            0xff,
            0xfe,
        ]);
        expect(decodeBrowserTunnelFrame(badUtf8)).toBeNull();

        // Invalid port 0 in OPEN.
        const zeroPort = encodeBrowserTunnelFrame({ type: 'open', flowId: 1, host: 'localhost', port: 80 });
        new DataView(zeroPort.buffer).setUint16(6, 0);
        expect(decodeBrowserTunnelFrame(zeroPort)).toBeNull();
    });

    test('validates destination hosts and ports strictly', () => {
        expect(isValidBrowserTunnelHost('localhost')).toBe(true);
        expect(isValidBrowserTunnelHost('127.0.0.1')).toBe(true);
        expect(isValidBrowserTunnelHost('::1')).toBe(true);
        expect(isValidBrowserTunnelHost('sub-1.example.test')).toBe(true);

        expect(isValidBrowserTunnelHost('')).toBe(false);
        expect(isValidBrowserTunnelHost('http://localhost')).toBe(false);
        expect(isValidBrowserTunnelHost('localhost:8080')).toBe(false);
        expect(isValidBrowserTunnelHost('[::1]')).toBe(false);
        expect(isValidBrowserTunnelHost('fe80::1%en0')).toBe(false);
        expect(isValidBrowserTunnelHost('bad host')).toBe(false);
        expect(isValidBrowserTunnelHost('-bad.test')).toBe(false);
        expect(isValidBrowserTunnelHost('a..b')).toBe(false);

        expect(isValidBrowserTunnelPort(1)).toBe(true);
        expect(isValidBrowserTunnelPort(65535)).toBe(true);
        expect(isValidBrowserTunnelPort(0)).toBe(false);
        expect(isValidBrowserTunnelPort(65536)).toBe(false);
        expect(isValidBrowserTunnelPort(80.5)).toBe(false);
    });
});
