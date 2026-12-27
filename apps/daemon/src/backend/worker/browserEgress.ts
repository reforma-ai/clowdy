import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { connect, isIP, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
    BROWSER_TUNNEL_CONNECT_TIMEOUT_MS,
    BROWSER_TUNNEL_MAX_FLOWS,
    BrowserTunnelErrorCode,
    isValidBrowserTunnelPort,
} from '@clowdy/protocol';
import { BrowserTunnelError } from '@clowdy/protocol/browserTunnelMux';

import type { WorkerStore } from './store';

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

export interface BrowserEgressOptions {
    /** Extra loopback/host-local ports owned by Clowdy (for example the daemon's HTTP, MCP, and ACP bridge ports). */
    protectedLoopbackPorts?: () => Iterable<number>;
    connectTimeoutMs?: number;
    /** Test seam for DNS. */
    lookup?: (host: string) => Promise<ResolvedAddress[]>;
    /** Test seam for TCP dialing. */
    connect?: (options: { host: string; port: number; family: 4 | 6; allowHalfOpen: true }) => Socket;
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

async function systemLookup(host: string): Promise<ResolvedAddress[]> {
    const found = await lookup(host, { all: true, verbatim: true });
    return found.map(({ address, family }) => ({ address, family: family as 4 | 6 }));
}

/** Opens connections from this computer for a browser on another one, only where such a browser may go. */
export class BrowserEgress {
    /** Lookups the system has not answered. It cannot cancel them, so they count until they end. */
    #lookups = 0;

    constructor(
        private readonly workerStore: WorkerStore,
        private readonly options: BrowserEgressOptions = {}
    ) {}

    async dial(host: string, port: number, closed: AbortSignal): Promise<Socket> {
        const timeout = this.options.connectTimeoutMs ?? BROWSER_TUNNEL_CONNECT_TIMEOUT_MS;
        const endsAt = Date.now() + timeout;
        const signal = AbortSignal.any([closed, AbortSignal.timeout(timeout)]);
        const addresses = await this.#resolve(host, signal);
        // One forbidden address refuses the name, so a rebinding record cannot hide behind a good one.
        for (const { address } of addresses) this.#check(address, port);
        let failure: unknown = new BrowserTunnelError(BrowserTunnelErrorCode.Unreachable);
        for (const [i, address] of addresses.entries()) {
            // An address that swallows packets leaves time for the next one.
            const share = Math.max(1, Math.ceil((endsAt - Date.now()) / (addresses.length - i)));
            try {
                return await this.#connect(address, port, AbortSignal.any([signal, AbortSignal.timeout(share)]));
            } catch (error) {
                failure = error;
                if (signal.aborted) break;
                if (error instanceof BrowserTunnelError && error.code === BrowserTunnelErrorCode.Denied) break;
            }
        }
        throw failure;
    }

    async #resolve(host: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
        const name = host.toLowerCase().replace(/\.$/, '');
        if (BLOCKED_METADATA_HOSTS.has(name)) throw new BrowserTunnelError(BrowserTunnelErrorCode.Denied);
        const family = isIP(name);
        if (family) return [{ address: name, family: family as 4 | 6 }];
        if (this.#lookups >= BROWSER_TUNNEL_MAX_FLOWS)
            throw new BrowserTunnelError(BrowserTunnelErrorCode.LimitExceeded);
        this.#lookups++;
        const answer = (this.options.lookup ?? systemLookup)(name).finally(() => this.#lookups--);
        return new Promise((resolve, reject) => {
            const stop = () => reject(new BrowserTunnelError(BrowserTunnelErrorCode.Timeout));
            signal.addEventListener('abort', stop, { once: true });
            if (signal.aborted) stop();
            answer
                .then(resolve, () => reject(new BrowserTunnelError(BrowserTunnelErrorCode.Unreachable)))
                .finally(() => signal.removeEventListener('abort', stop));
        });
    }

    async #connect({ address, family }: ResolvedAddress, port: number, signal: AbortSignal): Promise<Socket> {
        // Clowdy opens some of its own listeners late, so the answer may differ from the one for the whole name.
        this.#check(address, port);
        const socket = (this.options.connect ?? connect)({ host: address, port, family, allowHalfOpen: true });
        socket.on('error', () => {});
        try {
            await once(socket, 'connect', { signal });
            this.#check(socket.remoteAddress ?? address, socket.remotePort ?? port);
            return socket;
        } catch (error) {
            socket.destroy();
            if (error instanceof BrowserTunnelError) throw error;
            throw new BrowserTunnelError(
                signal.aborted ? BrowserTunnelErrorCode.Timeout : BrowserTunnelErrorCode.Unreachable
            );
        }
    }

    #check(address: string, port: number): void {
        const own = collectProtectedLoopbackPorts(this.workerStore, this.options.protectedLoopbackPorts);
        if (!checkBrowserTunnelEndpoint(address, port, own).allowed)
            throw new BrowserTunnelError(BrowserTunnelErrorCode.Denied);
    }
}
