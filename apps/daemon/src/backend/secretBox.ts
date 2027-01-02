import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_PATTERN = /^[A-Za-z0-9+/=_-]{43,44}$/;

export interface BackendSecretAad {
    teamId: string;
    serverId: string;
    field: 'env' | 'headers' | 'connection';
}

function parseEnvKey(raw: string): Buffer {
    const trimmed = raw.trim();
    if (HEX_KEY_PATTERN.test(trimmed)) {
        return Buffer.from(trimmed, 'hex');
    }
    if (BASE64_KEY_PATTERN.test(trimmed)) {
        const normalized = trimmed.replaceAll('-', '+').replaceAll('_', '/');
        const decoded = Buffer.from(normalized, 'base64');
        const canonical = decoded.toString('base64').replace(/=+$/, '');
        if (decoded.length === KEY_BYTES && canonical === normalized.replace(/=+$/, '')) {
            return decoded;
        }
    }
    throw new Error('CLOWDY_BACKEND_SECRET_KEY must be 64 hex characters or 32-byte base64');
}

function encodeAad(aad: BackendSecretAad): Buffer {
    return Buffer.from(JSON.stringify([aad.teamId, aad.serverId, aad.field]), 'utf8');
}

/**
 * Encrypts the secrets of MCP servers and of connected services at rest using AES-256-GCM with AAD bound to `(teamId, serverId, field)`; `serverId` is the ID of either.
 * Uses `CLOWDY_BACKEND_SECRET_KEY` when set, otherwise persists a 32-byte key in `<directory>/backend-secrets.key` (0600),
 * or an ephemeral in-memory key when `directory === ''` (in-memory tests only).
 */
export class BackendSecretBox {
    private readonly keyFile: string | null;
    private cachedKey: Buffer | null;

    constructor(directory: string, options: { envKey?: string } = {}) {
        const envKey = options.envKey !== undefined ? options.envKey : process.env.CLOWDY_BACKEND_SECRET_KEY;
        if (envKey !== undefined && envKey.trim() !== '') {
            this.cachedKey = parseEnvKey(envKey);
            this.keyFile = null;
        } else if (directory) {
            this.keyFile = join(directory, 'backend-secrets.key');
            this.cachedKey = null;
        } else {
            this.keyFile = null;
            this.cachedKey = randomBytes(KEY_BYTES);
        }
    }

    seal(plaintext: string, aad: BackendSecretAad): string {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv('aes-256-gcm', this.resolveKey(true), iv);
        cipher.setAAD(encodeAad(aad));
        const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    }

    open(ciphertext: string, aad: BackendSecretAad): string {
        if (!ciphertext.startsWith(PREFIX)) {
            throw new Error('Encrypted secret has an unsupported format');
        }
        const raw = Buffer.from(ciphertext.slice(PREFIX.length), 'base64');
        if (raw.length < IV_BYTES + TAG_BYTES) {
            throw new Error('Encrypted secret payload is truncated');
        }
        const iv = raw.subarray(0, IV_BYTES);
        const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
        const body = raw.subarray(IV_BYTES + TAG_BYTES);
        const decipher = createDecipheriv('aes-256-gcm', this.resolveKey(false), iv);
        decipher.setAAD(encodeAad(aad));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    }

    sealJson(record: Record<string, string>, aad: BackendSecretAad): string {
        return this.seal(JSON.stringify(record), aad);
    }

    openJson(ciphertext: string, aad: BackendSecretAad): Record<string, string> {
        const parsed: unknown = JSON.parse(this.open(ciphertext, aad));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Decrypted secret payload is not an object');
        }
        const result: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (typeof value !== 'string') {
                throw new Error('Decrypted secret map contains a non-string value');
            }
            result[key] = value;
        }
        return result;
    }

    private resolveKey(create: boolean): Buffer {
        if (this.cachedKey) return this.cachedKey;
        const keyFile = this.keyFile;
        if (!keyFile) {
            throw new Error('Backend secret key is not available');
        }
        try {
            const key = this.readKeyFile(keyFile);
            this.cachedKey = key;
            return key;
        } catch (error) {
            if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
        }
        mkdirSync(join(keyFile, '..'), { recursive: true, mode: 0o700 });
        try {
            writeFileSync(keyFile, randomBytes(KEY_BYTES), { mode: 0o600, flag: 'wx' });
            chmodSync(keyFile, 0o600);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
        const key = this.readKeyFile(keyFile);
        this.cachedKey = key;
        return key;
    }

    private readKeyFile(keyFile: string): Buffer {
        const key = readFileSync(keyFile);
        if (key.length !== KEY_BYTES) {
            throw new Error(`${keyFile} is not a key of ${KEY_BYTES} bytes`);
        }
        return key;
    }
}
