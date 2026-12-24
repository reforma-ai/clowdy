import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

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
