import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';

import type { BackendNetworkListener } from './server';

export interface LocalBackendNetwork {
    url: string;
    listener: BackendNetworkListener;
}

export function readBackendTLS(certFile: string, keyFile: string) {
    if (process.platform !== 'win32' && (statSync(keyFile).mode & 0o077) !== 0)
        throw new Error('Backend TLS key file must be private (0600)');
    const cert = readFileSync(certFile, 'utf8');
    const key = readFileSync(keyFile, 'utf8');
    const identity = new X509Certificate(cert);
    if (!identity.checkPrivateKey(createPrivateKey(key))) throw new Error('Backend TLS certificate and key must match');
    const now = Date.now();
    if (now < Date.parse(identity.validFrom) || now > Date.parse(identity.validTo))
        throw new Error('Backend TLS certificate must be current');
    return { cert, key };
}

/** Desktop's optional network.json. No file (or enabled: false) keeps its backend private. */
export function readLocalBackendNetwork(directory: string): LocalBackendNetwork | undefined {
    let text: string;
    try {
        text = readFileSync(join(directory, 'network.json'), 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new Error('Could not read backend network.json');
    }
    let config: Record<string, unknown>;
    try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        config = parsed as Record<string, unknown>;
    } catch {
        throw new Error('Backend network.json must contain a JSON object');
    }
    if (config.enabled === false) return undefined;
    if (config.enabled !== true) throw new Error('Backend network.json requires an explicit enabled boolean');
    const { hostname, port, url, certFile, keyFile } = config;
    if (typeof hostname !== 'string' || (!isIP(hostname) && hostname !== 'localhost'))
        throw new Error('Backend network hostname must be an IP address or localhost');
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)
        throw new Error('Backend network port must be between 1 and 65535');
    let address: URL;
    try {
        if (typeof url !== 'string') throw new Error();
        address = new URL(url);
        if (
            address.protocol !== 'https:' ||
            address.username ||
            address.password ||
            address.search ||
            address.hash ||
            address.pathname !== '/' ||
            Number(address.port || 443) !== port
        )
            throw new Error();
    } catch {
        throw new Error('Backend network url must be an https origin using the configured port');
    }
    const host = address.hostname.replace(/^\[|\]$/g, '');
    if (host === '0.0.0.0' || host === '::') throw new Error('Backend network url must name a reachable host');
    if (typeof certFile !== 'string' || !isAbsolute(certFile) || typeof keyFile !== 'string' || !isAbsolute(keyFile))
        throw new Error('Backend network certFile and keyFile must be absolute PEM file paths');
    let cert: string;
    let key: string;
    try {
        ({ cert, key } = readBackendTLS(certFile, keyFile));
        const identity = new X509Certificate(cert);
        if (!(isIP(host) ? identity.checkIP(host) : identity.checkHost(host))) throw new Error();
    } catch {
        throw new Error(
            'Backend TLS files must contain a current certificate for the network url and its matching key'
        );
    }
    return {
        url: address.origin,
        listener: { hostname, port: port as number, tls: { cert, key }, allowedHosts: [host] },
    };
}
