import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * The name `known_hosts` has for a server's key. The device's word for the server (`claimed`) can only be confirmed: it picks among the names of that key, and
 * opens a hashed entry, which has no name of its own to show.
 */
export function serverNameIn(knownHosts: string, key: Uint8Array, claimed?: string): string | undefined {
    const wanted = Buffer.from(key).toString('base64');
    const names: string[] = [];
    for (const line of knownHosts.split('\n')) {
        const fields = line.trim().split(/\s+/);
        // A marker (`@revoked`, `@cert-authority`) is not a server.
        if (line.startsWith('#') || fields.length < 3 || fields[0]!.startsWith('@') || fields[2] !== wanted) continue;
        for (const pattern of fields[0]!.split(',')) {
            const hashed = /^\|1\|([^|]+)\|([^|]+)$/.exec(pattern);
            if (hashed) {
                if (
                    claimed &&
                    createHmac('sha1', Buffer.from(hashed[1]!, 'base64'))
                        .update(claimed.toLowerCase())
                        .digest('base64') === hashed[2]
                )
                    names.push(claimed.toLowerCase());
            } else if (!/[*?!]/.test(pattern)) {
                names.push(pattern.replace(/^\[(.+)\]:(\d+)$/, '$1:$2'));
            }
        }
    }
    const isAddress = (name: string) => /^[\d.:a-f%]+$/i.test(name);
    return names.find(name => name === claimed?.toLowerCase()) ?? names.find(name => !isAddress(name)) ?? names[0];
}

export async function knownServerName(files: readonly string[], key: Uint8Array, claimed?: string) {
    for (const file of files) {
        const text = await readFile(file, 'utf8').catch(() => '');
        const name = serverNameIn(text, key, claimed);
        if (name) return name;
    }
    return undefined;
}
