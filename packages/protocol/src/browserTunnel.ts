export const BROWSER_TUNNEL_VERSION = 1;
export const BROWSER_TUNNEL_SUBPROTOCOL = 'clowdy.browser-tunnel.v1';
export const BROWSER_TUNNEL_OPERATION = 'browser-tunnel';
export const BROWSER_TUNNEL_PATH = '/v1/browser/tunnel';
export const BROWSER_TUNNEL_REST = 'browser/tunnel';

export const BROWSER_TUNNEL_HEADER_BYTES = 6;
export const BROWSER_TUNNEL_MAX_HOST_BYTES = 253;
export const BROWSER_TUNNEL_MAX_MESSAGE_BYTES = 256;
export const BROWSER_TUNNEL_MAX_DATA_BYTES = 32 * 1024;
/** Largest binary WebSocket frame carried on a browser tunnel (fits well inside the 64 KiB relay chunk). */
export const BROWSER_TUNNEL_MAX_FRAME_BYTES = BROWSER_TUNNEL_HEADER_BYTES + BROWSER_TUNNEL_MAX_DATA_BYTES;
export const BROWSER_TUNNEL_FLOW_WINDOW = 256 * 1024;
export const BROWSER_TUNNEL_CREDIT_BATCH = 32 * 1024;
export const BROWSER_TUNNEL_SESSION_UPLOAD_LIMIT = 512 * 1024;
export const BROWSER_TUNNEL_MAX_FLOWS = 64;
export const BROWSER_TUNNEL_MAX_PENDING_OPENS = 32;
export const BROWSER_TUNNEL_CONNECT_TIMEOUT_MS = 10_000;

export const BrowserTunnelFrameType = {
    Open: 1,
    OpenOk: 2,
    OpenErr: 3,
    Data: 4,
    Credit: 5,
    Eof: 6,
    Rst: 7,
} as const;

export const BrowserTunnelErrorCode = {
    Denied: 1,
    Unreachable: 2,
    Timeout: 3,
    LimitExceeded: 4,
    ProtocolError: 5,
    Cancelled: 6,
    PeerReset: 7,
} as const;

export type BrowserTunnelErrorCodeValue = (typeof BrowserTunnelErrorCode)[keyof typeof BrowserTunnelErrorCode];

export type BrowserTunnelFrame =
    | { type: 'open'; flowId: number; host: string; port: number }
    | { type: 'open-ok'; flowId: number; window: number }
    | { type: 'open-err'; flowId: number; code: BrowserTunnelErrorCodeValue; message: string }
    | { type: 'data'; flowId: number; data: Uint8Array }
    | { type: 'credit'; flowId: number; bytes: number }
    | { type: 'eof'; flowId: number }
    | { type: 'rst'; flowId: number; code: BrowserTunnelErrorCodeValue };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_LITERAL = new RegExp(`^${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`);
const DNS_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const IPV6_CHARS = /^[0-9a-fA-F:.]+$/;

const VALID_ERROR_CODES = new Set<number>(Object.values(BrowserTunnelErrorCode));

function isFlowId(value: number): boolean {
    return Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
}

export function isValidBrowserTunnelPort(port: number): boolean {
    return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Validates a bare hostname, IPv4 literal, or unbracketed IPv6 literal.
 * Rejects URLs, whitespace, control bytes, zone IDs, and malformed labels.
 */
export function isValidBrowserTunnelHost(raw: string): boolean {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > BROWSER_TUNNEL_MAX_HOST_BYTES) return false;
    if (/[\s/\\?#%[\]@:]/.test(raw)) {
        // Only bare IPv6 literals may contain colons (no brackets, no zone IDs).
        if (!raw.includes(':') || !IPV6_CHARS.test(raw) || raw.length < 2 || raw.length > 45) return false;
        const doubleColons = raw.split('::').length - 1;
        if (doubleColons > 1) return false;
        return true;
    }
    if (IPV4_LITERAL.test(raw)) return true;
    // Allow a single trailing root dot on a DNS name, reject leading dot or empty labels.
    const normalized = raw.endsWith('.') ? raw.slice(0, -1) : raw;
    if (!normalized || normalized.length > BROWSER_TUNNEL_MAX_HOST_BYTES) return false;
    const labels = normalized.split('.');
    return labels.every(label => DNS_LABEL.test(label));
}

function allocHeader(type: number, flowId: number, payloadLength: number): Uint8Array<ArrayBuffer> {
    if (!isFlowId(flowId)) throw new RangeError(`Invalid browser tunnel flowId: ${flowId}`);
    const frame = new Uint8Array(new ArrayBuffer(BROWSER_TUNNEL_HEADER_BYTES + payloadLength));
    frame[0] = BROWSER_TUNNEL_VERSION;
    frame[1] = type;
    new DataView(frame.buffer).setUint32(2, flowId);
    return frame;
}

export function encodeBrowserTunnelFrame(frame: BrowserTunnelFrame): Uint8Array<ArrayBuffer> {
    switch (frame.type) {
        case 'open': {
            if (!isValidBrowserTunnelHost(frame.host)) throw new RangeError('Invalid browser tunnel host');
            if (!isValidBrowserTunnelPort(frame.port)) throw new RangeError('Invalid browser tunnel port');
            const hostBytes = encoder.encode(frame.host);
            if (hostBytes.length > BROWSER_TUNNEL_MAX_HOST_BYTES) throw new RangeError('Host too long');
            const out = allocHeader(BrowserTunnelFrameType.Open, frame.flowId, 4 + hostBytes.length);
            const view = new DataView(out.buffer);
            view.setUint16(6, frame.port);
            view.setUint16(8, hostBytes.length);
            out.set(hostBytes, 10);
            return out;
        }
        case 'open-ok': {
            if (!Number.isInteger(frame.window) || frame.window < 1 || frame.window > BROWSER_TUNNEL_FLOW_WINDOW) {
                throw new RangeError('Invalid browser tunnel window');
            }
            const out = allocHeader(BrowserTunnelFrameType.OpenOk, frame.flowId, 4);
            new DataView(out.buffer).setUint32(6, frame.window);
            return out;
        }
        case 'open-err': {
            if (!VALID_ERROR_CODES.has(frame.code)) throw new RangeError('Invalid browser tunnel error code');
            const msgBytes = encoder.encode(frame.message.slice(0, BROWSER_TUNNEL_MAX_MESSAGE_BYTES));
            const trimmed =
                msgBytes.length > BROWSER_TUNNEL_MAX_MESSAGE_BYTES
                    ? msgBytes.subarray(0, BROWSER_TUNNEL_MAX_MESSAGE_BYTES)
                    : msgBytes;
            const out = allocHeader(BrowserTunnelFrameType.OpenErr, frame.flowId, 3 + trimmed.length);
            const view = new DataView(out.buffer);
            out[6] = frame.code;
            view.setUint16(7, trimmed.length);
            out.set(trimmed, 9);
            return out;
        }
        case 'data': {
            if (frame.data.byteLength < 1 || frame.data.byteLength > BROWSER_TUNNEL_MAX_DATA_BYTES) {
                throw new RangeError('Invalid browser tunnel data chunk size');
            }
            const out = allocHeader(BrowserTunnelFrameType.Data, frame.flowId, frame.data.byteLength);
            out.set(frame.data, BROWSER_TUNNEL_HEADER_BYTES);
            return out;
        }
        case 'credit': {
            if (!Number.isInteger(frame.bytes) || frame.bytes < 1 || frame.bytes > BROWSER_TUNNEL_FLOW_WINDOW) {
                throw new RangeError('Invalid browser tunnel credit');
            }
            const out = allocHeader(BrowserTunnelFrameType.Credit, frame.flowId, 4);
            new DataView(out.buffer).setUint32(6, frame.bytes);
            return out;
        }
        case 'eof': {
            return allocHeader(BrowserTunnelFrameType.Eof, frame.flowId, 0);
        }
        case 'rst': {
            if (!VALID_ERROR_CODES.has(frame.code)) throw new RangeError('Invalid browser tunnel reset code');
            const out = allocHeader(BrowserTunnelFrameType.Rst, frame.flowId, 1);
            out[6] = frame.code;
            return out;
        }
    }
}

export function decodeBrowserTunnelFrame(raw: Uint8Array): BrowserTunnelFrame | null {
    if (raw.byteLength < BROWSER_TUNNEL_HEADER_BYTES || raw.byteLength > BROWSER_TUNNEL_MAX_FRAME_BYTES) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (raw[0] !== BROWSER_TUNNEL_VERSION) return null;
    const type = raw[1];
    const flowId = view.getUint32(2);
    if (!isFlowId(flowId)) return null;

    switch (type) {
        case BrowserTunnelFrameType.Open: {
            if (raw.byteLength < 10) return null;
            const port = view.getUint16(6);
            const hostLen = view.getUint16(8);
            if (hostLen < 1 || hostLen > BROWSER_TUNNEL_MAX_HOST_BYTES || raw.byteLength !== 10 + hostLen) return null;
            let host: string;
            try {
                host = decoder.decode(raw.subarray(10, 10 + hostLen));
            } catch {
                return null;
            }
            if (!isValidBrowserTunnelHost(host) || !isValidBrowserTunnelPort(port)) return null;
            return { type: 'open', flowId, host, port };
        }
        case BrowserTunnelFrameType.OpenOk: {
            if (raw.byteLength !== 10) return null;
            const window = view.getUint32(6);
            if (window < 1 || window > BROWSER_TUNNEL_FLOW_WINDOW) return null;
            return { type: 'open-ok', flowId, window };
        }
        case BrowserTunnelFrameType.OpenErr: {
            if (raw.byteLength < 9) return null;
            const code = raw[6]!;
            const msgLen = view.getUint16(7);
            if (
                !VALID_ERROR_CODES.has(code) ||
                msgLen > BROWSER_TUNNEL_MAX_MESSAGE_BYTES ||
                raw.byteLength !== 9 + msgLen
            )
                return null;
            let message: string;
            try {
                message = decoder.decode(raw.subarray(9, 9 + msgLen));
            } catch {
                return null;
            }
            return { type: 'open-err', flowId, code: code as BrowserTunnelErrorCodeValue, message };
        }
        case BrowserTunnelFrameType.Data: {
            const payloadLen = raw.byteLength - BROWSER_TUNNEL_HEADER_BYTES;
            if (payloadLen < 1 || payloadLen > BROWSER_TUNNEL_MAX_DATA_BYTES) return null;
            return { type: 'data', flowId, data: raw.slice(BROWSER_TUNNEL_HEADER_BYTES) };
        }
        case BrowserTunnelFrameType.Credit: {
            if (raw.byteLength !== 10) return null;
            const bytes = view.getUint32(6);
            if (bytes < 1 || bytes > BROWSER_TUNNEL_FLOW_WINDOW) return null;
            return { type: 'credit', flowId, bytes };
        }
        case BrowserTunnelFrameType.Eof: {
            if (raw.byteLength !== BROWSER_TUNNEL_HEADER_BYTES) return null;
            return { type: 'eof', flowId };
        }
        case BrowserTunnelFrameType.Rst: {
            if (raw.byteLength !== 7) return null;
            const code = raw[6]!;
            if (!VALID_ERROR_CODES.has(code)) return null;
            return { type: 'rst', flowId, code: code as BrowserTunnelErrorCodeValue };
        }
        default:
            return null;
    }
}
