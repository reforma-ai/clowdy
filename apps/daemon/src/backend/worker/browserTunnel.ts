import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
    BROWSER_TUNNEL_CONNECT_TIMEOUT_MS,
    BROWSER_TUNNEL_CREDIT_BATCH,
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BROWSER_TUNNEL_MAX_FLOWS,
    BROWSER_TUNNEL_MAX_FRAME_BYTES,
    BROWSER_TUNNEL_MAX_PENDING_OPENS,
    BrowserTunnelErrorCode,
    type BrowserTunnelErrorCodeValue,
    type BrowserTunnelFrame,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
    isValidBrowserTunnelHost,
    isValidBrowserTunnelPort,
} from '@clowdy/protocol';

import { tunnelFrame, tunnelFrames } from '../workspace/socket';

import type { WorkerStore } from './store';

const SESSION_OUTPUT_HIGH_WATER = 1024 * 1024;
const FLOW_STAGE_HIGH_WATER = 64 * 1024;
const MAX_RECENTLY_CLOSED = 256;
const MAX_CONTROL_QUEUE_FRAMES = 512;
const MAX_CONTROL_QUEUE_BYTES = 256 * 1024;
const HALF_CLOSE_DRAIN_TIMEOUT_MS = 15_000;

const BLOCKED_METADATA_HOSTS = new Set([
    'metadata.google.internal',
    'metadata.goog',
    'metadata.azure.internal',
    'instance-data',
    'instance-data.ec2.internal',
    'metadata.aws.internal',
]);

export interface ResolvedAddress {
    address: string;
    family: 4 | 6;
}

export interface BrowserTunnelPolicyOptions {
    /** Extra loopback/host-local ports owned by Clowdy (for example the daemon's HTTP, MCP, and ACP bridge ports). */
    protectedLoopbackPorts?: () => Iterable<number>;
    /** Test seam for deterministic DNS resolution (defaults to `dns.lookup(..., { all: true, verbatim: true })`). */
    lookup?: (host: string) => Promise<ResolvedAddress[]>;
    /** Test seam for TCP dialing (defaults to `node:net.connect` with `allowHalfOpen: true`). */
    connect?: (options: { host: string; port: number; family: 4 | 6; allowHalfOpen: true }) => Socket;
    maxFlows?: number;
    maxPendingOpens?: number;
    maxPendingDnsLookups?: number;
    flowWindow?: number;
    connectTimeoutMs?: number;
    halfCloseTimeoutMs?: number;
    maxControlQueueFrames?: number;
    maxControlQueueBytes?: number;
}

/** Parses an IPv4 dotted quad into 4 octets, or `null` if invalid. */
function parseIpv4(raw: string): [number, number, number, number] | null {
    const parts = raw.split('.');
    if (parts.length !== 4) return null;
    const nums: number[] = [];
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        nums.push(n);
    }
    return nums as [number, number, number, number];
}

/** Parses an IPv6 address (including `::` compression and embedded IPv4 suffix) into 8 16-bit groups. */
function parseIpv6(raw: string): number[] | null {
    const bare = raw.replace(/%.*$/, '').toLowerCase();
    const doubleIdx = bare.indexOf('::');
    if (doubleIdx !== -1 && bare.indexOf('::', doubleIdx + 2) !== -1) return null;

    const expandSide = (side: string): number[] | null => {
        if (!side) return [];
        const parts = side.split(':');
        const out: number[] = [];
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i]!;
            if (part.includes('.')) {
                if (i !== parts.length - 1) return null;
                const v4 = parseIpv4(part);
                if (!v4) return null;
                out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
                out.push(Number.parseInt(part, 16));
            }
        }
        return out;
    };

    if (doubleIdx === -1) {
        const groups = expandSide(bare);
        return groups && groups.length === 8 ? groups : null;
    }
    const left = expandSide(bare.slice(0, doubleIdx));
    const right = expandSide(bare.slice(doubleIdx + 2));
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
}

type NormalizedIp = { version: 4; octets: [number, number, number, number] } | { version: 6; groups: number[] };

function ipv4FromWords(hi: number, lo: number): [number, number, number, number] {
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

/** Normalizes IPv4, IPv6, IPv4-mapped IPv6 (`::ffff:a.b.c.d`), and IPv4-translated IPv6 (`::ffff:0:a.b.c.d`). */
function normalizeIp(address: string): NormalizedIp | null {
    const bare = address.replace(/%.*$/, '').trim();
    const version = isIP(bare);
    if (version === 4) {
        const octets = parseIpv4(bare);
        return octets ? { version: 4, octets } : null;
    }
    if (version === 6) {
        const groups = parseIpv6(bare);
        if (!groups) return null;
        // ::ffff:a.b.c.d (IPv4-mapped) or ::ffff:0:a.b.c.d (IPv4-translated)
        const isMapped =
            groups[0] === 0 &&
            groups[1] === 0 &&
            groups[2] === 0 &&
            groups[3] === 0 &&
            groups[4] === 0 &&
            groups[5] === 0xffff;
        const isTranslated =
            groups[0] === 0 &&
            groups[1] === 0 &&
            groups[2] === 0 &&
            groups[3] === 0 &&
            groups[4] === 0xffff &&
            groups[5] === 0;
        if (isMapped || isTranslated) {
            return { version: 4, octets: ipv4FromWords(groups[6]!, groups[7]!) };
        }
        return { version: 6, groups };
    }
    return null;
}

function isLoopbackNormalized(ip: NormalizedIp): boolean {
    if (ip.version === 4) return ip.octets[0] === 127;
    return (
        ip.groups[0] === 0 &&
        ip.groups[1] === 0 &&
        ip.groups[2] === 0 &&
        ip.groups[3] === 0 &&
        ip.groups[4] === 0 &&
        ip.groups[5] === 0 &&
        ip.groups[6] === 0 &&
        ip.groups[7] === 1
    );
}

function ipEquals(a: NormalizedIp, b: NormalizedIp): boolean {
    if (a.version !== b.version) return false;
    if (a.version === 4 && b.version === 4) {
        return (
            a.octets[0] === b.octets[0] &&
            a.octets[1] === b.octets[1] &&
            a.octets[2] === b.octets[2] &&
            a.octets[3] === b.octets[3]
        );
    }
    if (a.version === 6 && b.version === 6) {
        return a.groups.every((g, i) => g === b.groups[i]);
    }
    return false;
}

function collectLocalHostIps(): NormalizedIp[] {
    const out: NormalizedIp[] = [];
    for (const entries of Object.values(networkInterfaces())) {
        if (!entries) continue;
        for (const entry of entries) {
            const parsed = normalizeIp(entry.address);
            if (parsed) out.push(parsed);
        }
    }
    return out;
}

/** Collects Clowdy's own privileged loopback ports (daemon server, lazy MCP/ACP listeners, and loopback paired backend URLs). */
export function collectProtectedLoopbackPorts(workerStore: WorkerStore, extra?: () => Iterable<number>): Set<number> {
    const ports = new Set<number>();
    if (extra) {
        for (const port of extra()) {
            if (isValidBrowserTunnelPort(port)) ports.add(port);
        }
    }
    for (const membership of workerStore.memberships()) {
        try {
            const parsed = new URL(membership.url);
            const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
            const isLoopbackName = host === 'localhost' || host.endsWith('.localhost');
            const normalized = normalizeIp(host);
            if (isLoopbackName || (normalized && isLoopbackNormalized(normalized))) {
                const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
                if (isValidBrowserTunnelPort(port)) ports.add(port);
            }
        } catch {
            // Ignore malformed stored URL.
        }
    }
    return ports;
}

function checkIpv4Octets(
    octets: [number, number, number, number],
    port: number,
    protectedLoopbackPorts: ReadonlySet<number>,
    localHostIps: readonly NormalizedIp[],
    denyAllLoopback = false
): { allowed: true } | { allowed: false; reason: string } {
    const [a, b, c, d] = octets;
    if (a === 0) return { allowed: false, reason: 'Unspecified address is not allowed' };
    if (a === 169 && b === 254) return { allowed: false, reason: 'Link-local and metadata endpoints are not allowed' };
    if (a === 100 && b === 100 && c === 100 && d === 200) {
        return { allowed: false, reason: 'Cloud metadata endpoints are not allowed' };
    }
    if (a >= 224) return { allowed: false, reason: 'Multicast and broadcast addresses are not allowed' };
    if (denyAllLoopback && a === 127) {
        return { allowed: false, reason: 'Embedded loopback IPv6 addresses are not allowed' };
    }
    const asIp: NormalizedIp = { version: 4, octets };
    if (protectedLoopbackPorts.has(port)) {
        if (a === 127 || localHostIps.some(local => ipEquals(local, asIp))) {
            return {
                allowed: false,
                reason: 'Protected Clowdy service listeners are not reachable through the browser tunnel',
            };
        }
    }
    return { allowed: true };
}

/**
 * Evaluates whether a single resolved IP + port is permitted for browser egress on the worker.
 * Preserves ordinary loopback preview servers and remote destinations while blocking:
 * - Unspecified / wildcard (`0.0.0.0/8`, `::/128`)
 * - Link-local & cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `100.100.100.200`)
 * - Deprecated/tunnelled/embedded IPv6 bypasses (`::/96` IPv4-compatible, `2001:0000::/32` Teredo,
 *   `64:ff9b::/96` & `64:ff9b:1::/48` NAT64, `2002::/16` 6to4 embedding blocked/loopback IPv4,
 *   `fec0::/10` site-local, `100::/64` discard)
 * - Multicast & broadcast (`224.0.0.0/4`, `240.0.0.0/4`, `ff00::/8`)
 * - Clowdy's own privileged loopback / host-local listeners
 */
export function checkBrowserTunnelEndpoint(
    address: string,
    port: number,
    protectedLoopbackPorts: ReadonlySet<number>,
    localHostIps: readonly NormalizedIp[] = collectLocalHostIps()
): { allowed: true } | { allowed: false; reason: string } {
    if (!isValidBrowserTunnelPort(port)) return { allowed: false, reason: 'Invalid destination port' };
    const ip = normalizeIp(address);
    if (!ip) return { allowed: false, reason: 'Invalid resolved IP address' };

    if (ip.version === 4) {
        return checkIpv4Octets(ip.octets, port, protectedLoopbackPorts, localHostIps);
    }

    const g = ip.groups;
    if (g.every(v => v === 0)) return { allowed: false, reason: 'Unspecified IPv6 address is not allowed' };

    // Deprecated IPv4-compatible IPv6 (`::/96`, excluding `::` and `::1`).
    if (
        g[0] === 0 &&
        g[1] === 0 &&
        g[2] === 0 &&
        g[3] === 0 &&
        g[4] === 0 &&
        g[5] === 0 &&
        !(g[6] === 0 && g[7] === 1)
    ) {
        return { allowed: false, reason: 'Deprecated IPv4-compatible IPv6 addresses are not allowed' };
    }

    // Link-local (`fe80::/10`), deprecated site-local (`fec0::/10`), multicast (`ff00::/8`), discard (`100::/64`).
    if ((g[0]! & 0xffc0) === 0xfe80) {
        return { allowed: false, reason: 'IPv6 link-local addresses are not allowed' };
    }
    if ((g[0]! & 0xffc0) === 0xfec0) {
        return { allowed: false, reason: 'Deprecated IPv6 site-local addresses are not allowed' };
    }
    if ((g[0]! & 0xff00) === 0xff00) return { allowed: false, reason: 'IPv6 multicast addresses are not allowed' };
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
        return { allowed: false, reason: 'IPv6 discard-only addresses are not allowed' };
    }

    // Teredo (`2001:0000::/32`) and local-use NAT64 (`64:ff9b:1::/48`) are conservatively denied.
    if (g[0] === 0x2001 && g[1] === 0x0000) {
        return { allowed: false, reason: 'Teredo IPv6 tunnel addresses are not allowed' };
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
        return { allowed: false, reason: 'Local-use NAT64 IPv6 addresses are not allowed' };
    }

    // Well-known NAT64 (`64:ff9b::/96`): validate embedded IPv4 in low 32 bits and forbid loopback embedding.
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        const embedded = ipv4FromWords(g[6]!, g[7]!);
        const verdict = checkIpv4Octets(embedded, port, protectedLoopbackPorts, localHostIps, true);
        if (!verdict.allowed) return verdict;
    }

    // 6to4 (`2002::/16`): validate embedded IPv4 in words 1..2 and forbid loopback/blocked embedding.
    if (g[0] === 0x2002) {
        const embedded = ipv4FromWords(g[1]!, g[2]!);
        const verdict = checkIpv4Octets(embedded, port, protectedLoopbackPorts, localHostIps, true);
        if (!verdict.allowed) return verdict;
    }

    // AWS IPv6 IMDS: fd00:ec2::254
    if (
        g[0] === 0xfd00 &&
        g[1] === 0x0ec2 &&
        g[2] === 0 &&
        g[3] === 0 &&
        g[4] === 0 &&
        g[5] === 0 &&
        g[6] === 0 &&
        g[7] === 0x0254
    ) {
        return { allowed: false, reason: 'Cloud metadata endpoints are not allowed' };
    }

    if (protectedLoopbackPorts.has(port)) {
        if (isLoopbackNormalized(ip) || localHostIps.some(local => ipEquals(local, ip))) {
            return {
                allowed: false,
                reason: 'Protected Clowdy service listeners are not reachable through the browser tunnel',
            };
        }
    }

    return { allowed: true };
}

function raceWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal
): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (signal.aborted) return Promise.resolve({ aborted: true });
    return new Promise((resolve, reject) => {
        const onAbort = () => resolve({ aborted: true });
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => {
                signal.removeEventListener('abort', onAbort);
                resolve({ aborted: false, value });
            },
            error => {
                signal.removeEventListener('abort', onAbort);
                if (signal.aborted) resolve({ aborted: true });
                else reject(error);
            }
        );
    });
}

async function resolveDestination(
    host: string,
    port: number,
    protectedPorts: ReadonlySet<number>,
    localHostIps: readonly NormalizedIp[],
    acquireDnsLookup: (host: string) => { allowed: false } | { allowed: true; promise: Promise<ResolvedAddress[]> },
    signal: AbortSignal
): Promise<
    | { ok: true; addresses: ResolvedAddress[] }
    | { ok: false; aborted?: true; code: BrowserTunnelErrorCodeValue; message: string }
> {
    if (!isValidBrowserTunnelHost(host) || !isValidBrowserTunnelPort(port)) {
        return { ok: false, code: BrowserTunnelErrorCode.Denied, message: 'Invalid destination host or port' };
    }
    const normalizedHost = host.trim().toLowerCase().replace(/\.$/, '');
    if (BLOCKED_METADATA_HOSTS.has(normalizedHost)) {
        return {
            ok: false,
            code: BrowserTunnelErrorCode.Denied,
            message: 'Cloud metadata hostnames are not allowed',
        };
    }

    let candidates: ResolvedAddress[];
    const ipVersion = isIP(normalizedHost);
    if (ipVersion === 4 || ipVersion === 6) {
        candidates = [{ address: normalizedHost, family: ipVersion }];
    } else {
        try {
            const acquired = acquireDnsLookup(normalizedHost);
            if (!acquired.allowed) {
                return {
                    ok: false,
                    code: BrowserTunnelErrorCode.LimitExceeded,
                    message: 'Too many concurrent DNS lookups',
                };
            }
            const looked = await raceWithAbort(acquired.promise, signal);
            if (looked.aborted) {
                return {
                    ok: false,
                    aborted: true,
                    code: BrowserTunnelErrorCode.Cancelled,
                    message: 'DNS lookup aborted',
                };
            }
            candidates = looked.value;
        } catch {
            return {
                ok: false,
                code: BrowserTunnelErrorCode.Unreachable,
                message: 'Could not resolve destination host',
            };
        }
    }

    if (candidates.length === 0) {
        return {
            ok: false,
            code: BrowserTunnelErrorCode.Unreachable,
            message: 'Destination host returned no addresses',
        };
    }

    // Fail closed if ANY resolved record points to a denied endpoint (blocks mixed-record DNS rebinding).
    for (const candidate of candidates) {
        const verdict = checkBrowserTunnelEndpoint(candidate.address, port, protectedPorts, localHostIps);
        if (!verdict.allowed) {
            return { ok: false, code: BrowserTunnelErrorCode.Denied, message: verdict.reason };
        }
    }

    return { ok: true, addresses: candidates };
}

interface PendingFlow {
    id: number;
    state: 'opening';
    abort: AbortController;
}

interface OpenFlow {
    id: number;
    state: 'open';
    socket: Socket;
    sendCredit: number;
    recvAllowed: number;
    recvConsumed: number;
    inCreditQueue: boolean;
    outboundChunks: Uint8Array[];
    outboundBytes: number;
    inRoundRobin: boolean;
    writeQueue: Uint8Array[];
    writingDrain: boolean;
    clientEnded: boolean;
    socketEnded: boolean;
    socketFinished: boolean;
    remoteEnded: boolean;
    sentEof: boolean;
    halfCloseTimer?: ReturnType<typeof setTimeout>;
}

type FlowEntry = PendingFlow | OpenFlow;

/**
 * Worker-side multiplexed browser TCP tunnel carrying concurrent flows over one authorized WebSocket.
 * Never cancels `input` before returning a `Response`; `connectWorkspace` handles upload cleanup on teardown.
 */
export function openBrowserTunnel(
    workerStore: WorkerStore,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options: BrowserTunnelPolicyOptions = {}
): Response {
    const maxFlows = options.maxFlows ?? BROWSER_TUNNEL_MAX_FLOWS;
    const maxPendingOpens = options.maxPendingOpens ?? BROWSER_TUNNEL_MAX_PENDING_OPENS;
    const maxPendingDnsLookups = options.maxPendingDnsLookups ?? maxPendingOpens;
    const flowWindow = options.flowWindow ?? BROWSER_TUNNEL_FLOW_WINDOW;
    const connectTimeoutMs = options.connectTimeoutMs ?? BROWSER_TUNNEL_CONNECT_TIMEOUT_MS;
    const halfCloseTimeoutMs = options.halfCloseTimeoutMs ?? HALF_CLOSE_DRAIN_TIMEOUT_MS;
    const maxControlQueueFrames = options.maxControlQueueFrames ?? MAX_CONTROL_QUEUE_FRAMES;
    const maxControlQueueBytes = options.maxControlQueueBytes ?? MAX_CONTROL_QUEUE_BYTES;
    const lookupFn =
        options.lookup ??
        (async (host: string) => {
            const results = await dnsLookup(host, { all: true, verbatim: true });
            return results.map(r => ({ address: r.address, family: r.family as 4 | 6 }));
        });
    const connectFn = options.connect ?? (opts => netConnect(opts));

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let flushingOutput = false;
    let pendingOpens = 0;
    let activeDnsLookups = 0;
    const stopInput = new AbortController();
    const flows = new Map<number, FlowEntry>();
    const recentlyClosed: number[] = [];
    const recentlyClosedSet = new Set<number>();
    const controlQueue: Uint8Array[] = [];
    let controlQueueBytes = 0;
    const creditFlows: OpenFlow[] = [];
    const readyFlows: OpenFlow[] = [];

    const acquireDnsLookup = (
        host: string
    ): { allowed: false } | { allowed: true; promise: Promise<ResolvedAddress[]> } => {
        if (activeDnsLookups >= maxPendingDnsLookups) {
            return { allowed: false };
        }
        activeDnsLookups++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            activeDnsLookups = Math.max(0, activeDnsLookups - 1);
        };
        let promise: Promise<ResolvedAddress[]>;
        try {
            promise = Promise.resolve(lookupFn(host));
        } catch (error) {
            release();
            throw error;
        }
        // Keep counting this DNS lookup until the underlying promise actually settles, even if the open waiter cancels.
        promise.then(release, release);
        return { allowed: true, promise };
    };

    const clearHalfCloseTimer = (flow: OpenFlow) => {
        if (flow.halfCloseTimer !== undefined) {
            clearTimeout(flow.halfCloseTimer);
            flow.halfCloseTimer = undefined;
        }
    };

    const armHalfCloseTimer = (flow: OpenFlow) => {
        if (closed || flows.get(flow.id) !== flow || flow.socketFinished) return;
        if (flow.halfCloseTimer !== undefined) return;
        flow.halfCloseTimer = setTimeout(() => {
            flow.halfCloseTimer = undefined;
            if (closed || flows.get(flow.id) !== flow || flow.socketFinished) return;
            resetFlow(flow.id, BrowserTunnelErrorCode.Timeout, true);
        }, halfCloseTimeoutMs);
    };

    const markClosed = (flowId: number) => {
        if (recentlyClosedSet.has(flowId)) return;
        recentlyClosed.push(flowId);
        recentlyClosedSet.add(flowId);
        if (recentlyClosed.length > MAX_RECENTLY_CLOSED) {
            const oldest = recentlyClosed.shift()!;
            recentlyClosedSet.delete(oldest);
        }
    };

    const enqueueControl = (frame: BrowserTunnelFrame) => {
        if (closed) return;
        const encoded = tunnelFrame(encodeBrowserTunnelFrame(frame));
        if (
            controlQueue.length >= maxControlQueueFrames ||
            controlQueueBytes + encoded.byteLength > maxControlQueueBytes
        ) {
            closeAll();
            return;
        }
        controlQueue.push(encoded);
        controlQueueBytes += encoded.byteLength;
        flushOutput();
    };

    const scheduleFlow = (flow: OpenFlow) => {
        if (closed || flow.inRoundRobin) return;
        if (flow.outboundChunks.length === 0 && !(flow.remoteEnded && !flow.sentEof)) return;
        if (flow.outboundChunks.length > 0 && flow.sendCredit <= 0) return;
        flow.inRoundRobin = true;
        readyFlows.push(flow);
        flushOutput();
    };

    const maybeCleanupFlow = (flow: OpenFlow) => {
        if (flow.sentEof && flow.socketFinished && flows.get(flow.id) === flow) {
            clearHalfCloseTimer(flow);
            flow.recvConsumed = 0;
            flow.inCreditQueue = false;
            flows.delete(flow.id);
            markClosed(flow.id);
            if (!flow.socket.destroyed) flow.socket.destroy();
        }
    };

    const resetFlow = (flowId: number, code: BrowserTunnelErrorCodeValue, notifyClient: boolean) => {
        const entry = flows.get(flowId);
        if (!entry) return;
        flows.delete(flowId);
        markClosed(flowId);
        if (entry.state === 'opening') {
            entry.abort.abort();
        } else {
            clearHalfCloseTimer(entry);
            entry.recvConsumed = 0;
            entry.inCreditQueue = false;
            entry.outboundChunks.length = 0;
            entry.outboundBytes = 0;
            entry.writeQueue.length = 0;
            if (!entry.socket.destroyed) entry.socket.destroy();
        }
        if (notifyClient && !closed) {
            enqueueControl({ type: 'rst', flowId, code });
        }
    };

    const flushOutput = () => {
        if (closed || !controller || flushingOutput) return;
        flushingOutput = true;
        try {
            while (!closed && (controller.desiredSize ?? 0) > 0) {
                if (controlQueue.length > 0) {
                    const frame = controlQueue.shift()!;
                    controlQueueBytes = Math.max(0, controlQueueBytes - frame.byteLength);
                    controller.enqueue(frame);
                    continue;
                }
                if (creditFlows.length > 0) {
                    const flow = creditFlows.shift()!;
                    flow.inCreditQueue = false;
                    if (flows.get(flow.id) !== flow || flow.recvConsumed <= 0) continue;
                    const grant = Math.min(flow.recvConsumed, flowWindow - flow.recvAllowed);
                    if (grant > 0) {
                        flow.recvConsumed -= grant;
                        flow.recvAllowed += grant;
                        controller.enqueue(
                            tunnelFrame(encodeBrowserTunnelFrame({ type: 'credit', flowId: flow.id, bytes: grant }))
                        );
                    }
                    continue;
                }
                if (readyFlows.length === 0) break;
                const flow = readyFlows.shift()!;
                flow.inRoundRobin = false;
                if (flows.get(flow.id) !== flow) continue;

                if (flow.outboundChunks.length > 0 && flow.sendCredit > 0) {
                    const head = flow.outboundChunks[0]!;
                    const limit = Math.min(head.byteLength, BROWSER_TUNNEL_MAX_DATA_BYTES, flow.sendCredit);
                    let slice: Uint8Array;
                    if (limit === head.byteLength) {
                        slice = flow.outboundChunks.shift()!;
                    } else {
                        slice = head.subarray(0, limit);
                        flow.outboundChunks[0] = head.subarray(limit);
                    }
                    flow.outboundBytes -= slice.byteLength;
                    flow.sendCredit -= slice.byteLength;
                    controller.enqueue(
                        tunnelFrame(encodeBrowserTunnelFrame({ type: 'data', flowId: flow.id, data: slice }))
                    );

                    if (flow.outboundBytes < FLOW_STAGE_HIGH_WATER && flow.sendCredit > 0 && !flow.socket.destroyed) {
                        flow.socket.resume();
                    }
                    if (flow.outboundChunks.length > 0 && flow.sendCredit > 0) {
                        flow.inRoundRobin = true;
                        readyFlows.push(flow);
                    } else if (flow.outboundChunks.length === 0 && flow.remoteEnded && !flow.sentEof) {
                        flow.sentEof = true;
                        enqueueControl({ type: 'eof', flowId: flow.id });
                        if (flow.writingDrain && !flow.socketFinished) armHalfCloseTimer(flow);
                        maybeCleanupFlow(flow);
                    }
                    continue;
                }

                if (flow.outboundChunks.length === 0 && flow.remoteEnded && !flow.sentEof) {
                    flow.sentEof = true;
                    enqueueControl({ type: 'eof', flowId: flow.id });
                    if (flow.writingDrain && !flow.socketFinished) armHalfCloseTimer(flow);
                    maybeCleanupFlow(flow);
                }
            }
        } finally {
            flushingOutput = false;
        }
    };

    const closeAll = () => {
        if (closed) return;
        closed = true;
        for (const entry of flows.values()) {
            if (entry.state === 'opening') {
                entry.abort.abort();
            } else {
                clearHalfCloseTimer(entry);
                entry.recvConsumed = 0;
                entry.inCreditQueue = false;
                entry.outboundChunks.length = 0;
                entry.writeQueue.length = 0;
                if (!entry.socket.destroyed) entry.socket.destroy();
            }
        }
        flows.clear();
        controlQueue.length = 0;
        controlQueueBytes = 0;
        creditFlows.length = 0;
        readyFlows.length = 0;
        try {
            controller.close();
        } catch {
            // Stream may already be closed.
        }
    };

    const scheduleUploadCredit = (flow: OpenFlow, consumed: number, flushResidual = false) => {
        if (closed || flows.get(flow.id) !== flow) return;
        if (consumed > 0) flow.recvConsumed += consumed;
        if (flow.recvConsumed <= 0) return;
        if (flushResidual || flow.recvConsumed >= BROWSER_TUNNEL_CREDIT_BATCH || flow.recvAllowed <= flowWindow / 2) {
            if (!flow.inCreditQueue) {
                flow.inCreditQueue = true;
                creditFlows.push(flow);
            }
            flushOutput();
        }
    };

    const pumpFlowWrite = (flow: OpenFlow) => {
        if (closed || flows.get(flow.id) !== flow || flow.writingDrain || flow.socket.destroyed) return;
        while (flow.writeQueue.length > 0) {
            const chunk = flow.writeQueue.shift()!;
            const ok = flow.socket.write(chunk);
            if (ok) {
                scheduleUploadCredit(flow, chunk.byteLength, false);
            } else {
                flow.writingDrain = true;
                if (flow.clientEnded || flow.sentEof) armHalfCloseTimer(flow);
                const pendingBytes = chunk.byteLength;
                flow.socket.once('drain', () => {
                    flow.writingDrain = false;
                    if (closed || flows.get(flow.id) !== flow || flow.socket.destroyed) return;
                    if (!flow.clientEnded) clearHalfCloseTimer(flow);
                    scheduleUploadCredit(flow, pendingBytes, false);
                    pumpFlowWrite(flow);
                });
                return;
            }
        }
        // Schedule any residual upload credit once the flow's write queue has drained so small uploads on long-lived
        // flows never starve Desktop's aggregate session upload budget, without queuing duplicate control frames.
        scheduleUploadCredit(flow, 0, true);
        if (flow.clientEnded && !flow.socketEnded && !flow.socket.destroyed) {
            flow.socketEnded = true;
            flow.socket.end();
        }
    };

    const dialValidated = async (
        addresses: ResolvedAddress[],
        port: number,
        localHostIps: readonly NormalizedIp[],
        openSignal: AbortSignal,
        deadlineAt: number
    ): Promise<{ ok: true; socket: Socket } | { ok: false; code: BrowserTunnelErrorCodeValue; message: string }> => {
        let lastCode: BrowserTunnelErrorCodeValue = BrowserTunnelErrorCode.Unreachable;
        let lastMessage = 'Could not connect to destination';
        for (let i = 0; i < addresses.length; i++) {
            const candidate = addresses[i]!;
            if (openSignal.aborted || closed) {
                const timedOut = openSignal.reason === 'timeout';
                return {
                    ok: false,
                    code: timedOut ? BrowserTunnelErrorCode.Timeout : BrowserTunnelErrorCode.Cancelled,
                    message: timedOut ? 'Destination connection timed out' : 'Flow open cancelled',
                };
            }
            const remainingMs = deadlineAt - Date.now();
            if (remainingMs <= 0) {
                return {
                    ok: false,
                    code: BrowserTunnelErrorCode.Timeout,
                    message: 'Destination connection timed out',
                };
            }
            // Re-check lazily started Clowdy listeners (MCP proxy, ACP tool bridge) right before dialing.
            const protectedBeforeDial = collectProtectedLoopbackPorts(workerStore, options.protectedLoopbackPorts);
            const preDialVerdict = checkBrowserTunnelEndpoint(
                candidate.address,
                port,
                protectedBeforeDial,
                localHostIps
            );
            if (!preDialVerdict.allowed) {
                return { ok: false, code: BrowserTunnelErrorCode.Denied, message: preDialVerdict.reason };
            }

            // Divide the remaining connect budget fairly across remaining candidate IPs so one blackholed record
            // cannot consume the entire timeout before trying the next candidate.
            const remainingCandidates = addresses.length - i;
            const perAttemptMs = Math.max(1, Math.ceil(remainingMs / remainingCandidates));
            const attemptAbort = new AbortController();
            const attemptTimer = setTimeout(() => attemptAbort.abort('attempt-timeout'), perAttemptMs);
            const combinedSignal = AbortSignal.any([openSignal, attemptAbort.signal]);

            const attempt = await new Promise<
                { ok: true; socket: Socket } | { ok: false; code: BrowserTunnelErrorCodeValue; message: string }
            >(resolve => {
                const socket = connectFn({
                    host: candidate.address,
                    port,
                    family: candidate.family,
                    allowHalfOpen: true,
                });
                let settled = false;
                const finish = (
                    result:
                        | { ok: true; socket: Socket }
                        | { ok: false; code: BrowserTunnelErrorCodeValue; message: string }
                ) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(attemptTimer);
                    combinedSignal.removeEventListener('abort', onAbort);
                    socket.off('connect', onConnect);
                    socket.off('error', onError);
                    resolve(result);
                };
                const onAbort = () => {
                    socket.destroy();
                    const isTimeout = attemptAbort.signal.aborted || openSignal.reason === 'timeout';
                    finish({
                        ok: false,
                        code: isTimeout ? BrowserTunnelErrorCode.Timeout : BrowserTunnelErrorCode.Cancelled,
                        message: isTimeout ? 'Destination connection timed out' : 'Flow open cancelled',
                    });
                };
                const onConnect = () => {
                    // Defense-in-depth: re-verify the actual connected peer endpoint against current protected ports.
                    const actualIp = socket.remoteAddress ?? candidate.address;
                    const actualPort = socket.remotePort ?? port;
                    const protectedAtConnect = collectProtectedLoopbackPorts(
                        workerStore,
                        options.protectedLoopbackPorts
                    );
                    const verdict = checkBrowserTunnelEndpoint(actualIp, actualPort, protectedAtConnect, localHostIps);
                    if (!verdict.allowed) {
                        socket.destroy();
                        finish({ ok: false, code: BrowserTunnelErrorCode.Denied, message: verdict.reason });
                        return;
                    }
                    finish({ ok: true, socket });
                };
                const onError = (error: NodeJS.ErrnoException) => {
                    socket.destroy();
                    finish({
                        ok: false,
                        code: BrowserTunnelErrorCode.Unreachable,
                        message: error.code ? `Connection failed (${error.code})` : 'Connection failed',
                    });
                };
                combinedSignal.addEventListener('abort', onAbort, { once: true });
                socket.once('connect', onConnect);
                socket.once('error', onError);
            });

            if (attempt.ok) return attempt;
            if (attempt.code === BrowserTunnelErrorCode.Denied || openSignal.aborted) {
                return attempt;
            }
            lastCode = attempt.code;
            lastMessage = attempt.message;
        }
        return { ok: false, code: lastCode, message: lastMessage };
    };

    const startOpenFlow = (flowId: number, host: string, port: number) => {
        const pendingAbort = new AbortController();
        const pending: PendingFlow = { id: flowId, state: 'opening', abort: pendingAbort };
        flows.set(flowId, pending);
        pendingOpens++;

        const deadlineAt = Date.now() + connectTimeoutMs;
        const timeout = setTimeout(() => {
            pendingAbort.abort('timeout');
        }, connectTimeoutMs);

        void (async () => {
            try {
                const protectedPorts = collectProtectedLoopbackPorts(workerStore, options.protectedLoopbackPorts);
                const localHostIps = collectLocalHostIps();
                const resolved = await resolveDestination(
                    host,
                    port,
                    protectedPorts,
                    localHostIps,
                    acquireDnsLookup,
                    pendingAbort.signal
                );
                if (closed || flows.get(flowId) !== pending) return;
                if (pendingAbort.signal.aborted || (!resolved.ok && resolved.aborted)) {
                    const timedOut = pendingAbort.signal.reason === 'timeout';
                    flows.delete(flowId);
                    markClosed(flowId);
                    if (timedOut) {
                        enqueueControl({
                            type: 'open-err',
                            flowId,
                            code: BrowserTunnelErrorCode.Timeout,
                            message: 'Destination connection timed out',
                        });
                    }
                    return;
                }
                if (!resolved.ok) {
                    flows.delete(flowId);
                    markClosed(flowId);
                    enqueueControl({ type: 'open-err', flowId, code: resolved.code, message: resolved.message });
                    return;
                }

                const dialed = await dialValidated(
                    resolved.addresses,
                    port,
                    localHostIps,
                    pendingAbort.signal,
                    deadlineAt
                );
                if (closed || flows.get(flowId) !== pending) {
                    if (dialed.ok) dialed.socket.destroy();
                    return;
                }
                if (!dialed.ok) {
                    flows.delete(flowId);
                    markClosed(flowId);
                    const timedOut = pendingAbort.signal.aborted && pendingAbort.signal.reason === 'timeout';
                    enqueueControl({
                        type: 'open-err',
                        flowId,
                        code: timedOut ? BrowserTunnelErrorCode.Timeout : dialed.code,
                        message: timedOut ? 'Destination connection timed out' : dialed.message,
                    });
                    return;
                }

                const socket = dialed.socket;
                socket.setNoDelay(true);
                const openFlow: OpenFlow = {
                    id: flowId,
                    state: 'open',
                    socket,
                    sendCredit: flowWindow,
                    recvAllowed: flowWindow,
                    recvConsumed: 0,
                    inCreditQueue: false,
                    outboundChunks: [],
                    outboundBytes: 0,
                    inRoundRobin: false,
                    writeQueue: [],
                    writingDrain: false,
                    clientEnded: false,
                    socketEnded: false,
                    socketFinished: false,
                    remoteEnded: false,
                    sentEof: false,
                };
                flows.set(flowId, openFlow);
                enqueueControl({ type: 'open-ok', flowId, window: flowWindow });

                socket.on('data', (chunk: Buffer) => {
                    if (closed || flows.get(flowId) !== openFlow) return;
                    const copy = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                    openFlow.outboundChunks.push(copy);
                    openFlow.outboundBytes += copy.byteLength;
                    if (openFlow.outboundBytes >= FLOW_STAGE_HIGH_WATER || openFlow.sendCredit <= 0) {
                        socket.pause();
                    }
                    scheduleFlow(openFlow);
                });

                socket.once('finish', () => {
                    if (closed || flows.get(flowId) !== openFlow) return;
                    clearHalfCloseTimer(openFlow);
                    openFlow.socketFinished = true;
                    maybeCleanupFlow(openFlow);
                });

                socket.once('end', () => {
                    if (closed || flows.get(flowId) !== openFlow) return;
                    openFlow.remoteEnded = true;
                    scheduleFlow(openFlow);
                });

                socket.once('error', () => {
                    if (closed || flows.get(flowId) !== openFlow) return;
                    resetFlow(flowId, BrowserTunnelErrorCode.PeerReset, true);
                });

                socket.once('close', hadError => {
                    if (closed || flows.get(flowId) !== openFlow) return;
                    clearHalfCloseTimer(openFlow);
                    openFlow.socketFinished = true;
                    if (hadError) {
                        resetFlow(flowId, BrowserTunnelErrorCode.PeerReset, true);
                    } else {
                        if (!openFlow.remoteEnded) {
                            openFlow.remoteEnded = true;
                            scheduleFlow(openFlow);
                        }
                        maybeCleanupFlow(openFlow);
                    }
                });
            } catch {
                if (flows.get(flowId) === pending) {
                    flows.delete(flowId);
                    markClosed(flowId);
                    enqueueControl({
                        type: 'open-err',
                        flowId,
                        code: BrowserTunnelErrorCode.Unreachable,
                        message: 'Destination open failed',
                    });
                }
            } finally {
                clearTimeout(timeout);
                pendingOpens = Math.max(0, pendingOpens - 1);
            }
        })();
    };

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: () => {
                flushOutput();
            },
            cancel: () => {
                closeAll();
            },
        },
        { highWaterMark: SESSION_OUTPUT_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
    );

    const onAbort = () => {
        stopInput.abort();
        closeAll();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    void (async () => {
        try {
            for await (const raw of tunnelFrames(input, BROWSER_TUNNEL_MAX_FRAME_BYTES, stopInput.signal)) {
                if (signal.aborted) break;
                if (closed) continue;
                if (typeof raw === 'string') {
                    closeAll();
                    continue;
                }
                const frame = decodeBrowserTunnelFrame(raw);
                if (!frame) {
                    closeAll();
                    continue;
                }

                switch (frame.type) {
                    case 'open': {
                        if (flows.has(frame.flowId)) {
                            closeAll();
                            continue;
                        }
                        if (flows.size >= maxFlows || pendingOpens >= maxPendingOpens) {
                            enqueueControl({
                                type: 'open-err',
                                flowId: frame.flowId,
                                code: BrowserTunnelErrorCode.LimitExceeded,
                                message: 'Too many concurrent browser tunnel flows',
                            });
                            break;
                        }
                        startOpenFlow(frame.flowId, frame.host, frame.port);
                        break;
                    }
                    case 'data': {
                        const entry = flows.get(frame.flowId);
                        if (!entry) {
                            if (!recentlyClosedSet.has(frame.flowId)) {
                                enqueueControl({
                                    type: 'rst',
                                    flowId: frame.flowId,
                                    code: BrowserTunnelErrorCode.ProtocolError,
                                });
                            }
                            break;
                        }
                        if (entry.state !== 'open' || entry.clientEnded) {
                            resetFlow(frame.flowId, BrowserTunnelErrorCode.ProtocolError, true);
                            break;
                        }
                        if (frame.data.byteLength > entry.recvAllowed) {
                            // Peer violated per-flow upload credit window.
                            closeAll();
                            continue;
                        }
                        entry.recvAllowed -= frame.data.byteLength;
                        entry.writeQueue.push(frame.data);
                        pumpFlowWrite(entry);
                        break;
                    }
                    case 'credit': {
                        const entry = flows.get(frame.flowId);
                        if (!entry) {
                            if (!recentlyClosedSet.has(frame.flowId)) {
                                enqueueControl({
                                    type: 'rst',
                                    flowId: frame.flowId,
                                    code: BrowserTunnelErrorCode.ProtocolError,
                                });
                            }
                            break;
                        }
                        if (entry.state !== 'open') break;
                        if (entry.sendCredit + frame.bytes > flowWindow) {
                            closeAll();
                            continue;
                        }
                        entry.sendCredit += frame.bytes;
                        if (entry.outboundBytes < FLOW_STAGE_HIGH_WATER && !entry.socket.destroyed) {
                            entry.socket.resume();
                        }
                        scheduleFlow(entry);
                        break;
                    }
                    case 'eof': {
                        const entry = flows.get(frame.flowId);
                        if (!entry || entry.state !== 'open') break;
                        entry.clientEnded = true;
                        if (entry.socket.writableFinished) {
                            entry.socketFinished = true;
                        } else {
                            armHalfCloseTimer(entry);
                        }
                        pumpFlowWrite(entry);
                        maybeCleanupFlow(entry);
                        break;
                    }
                    case 'rst': {
                        resetFlow(frame.flowId, frame.code, false);
                        break;
                    }
                    default: {
                        // Client must never send worker-only frames (`open-ok`, `open-err`).
                        closeAll();
                        continue;
                    }
                }
            }
        } catch {
            // Stream closed or invalid tunnel framing.
        } finally {
            signal.removeEventListener('abort', onAbort);
            closeAll();
        }
    })();

    return new Response(output);
}
