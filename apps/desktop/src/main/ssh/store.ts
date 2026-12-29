import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

const text = z.string().min(1).max(500);

/** What an answer is good for. Every field has to be the same for it to be used again. */
const subjectSchema = z.strictObject({
    deviceId: text,
    kind: z.enum(['login', 'signature']),
    /** Fingerprint of the key that signs. */
    key: text,
    /** Fingerprint of the server's key, and the account on it. */
    server: text.optional(),
    user: text.optional(),
    /** What an SSH signature is for. */
    namespace: text.optional(),
});
export type SshSubject = z.infer<typeof subjectSchema>;

const settingsSchema = z.strictObject({
    /** Whether the user's own devices may ask at all. */
    enabled: z.boolean(),
    touchId: z.boolean(),
    /** Fingerprints of the keys that no device sees. */
    hiddenKeys: z.array(text),
    /** The devices that connected, each with the account and machine its answers are for. */
    devices: z.record(text, z.strictObject({ name: text, deviceKey: text })),
    rules: z.array(z.strictObject({ id: text, allow: z.boolean(), host: text.optional(), subject: subjectSchema })),
});
export type SshSharingSettings = z.infer<typeof settingsSchema>;

const NOTHING_SHARED: SshSharingSettings = {
    enabled: false,
    touchId: false,
    hiddenKeys: [],
    devices: {},
    rules: [],
};

/** Who may ask for this Mac's SSH keys. Written by the main process alone. A file that cannot be read shares nothing. */
export class SshSharingStore {
    #value: SshSharingSettings = NOTHING_SHARED;

    constructor(private readonly file: string) {
        try {
            this.#value = settingsSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
        } catch {
            // No file yet, or one that is not ours to guess at.
        }
    }

    get value(): SshSharingSettings {
        return this.#value;
    }

    save(change: Partial<SshSharingSettings>): void {
        const value = settingsSchema.parse({ ...this.#value, ...change });
        const temp = `${this.file}.tmp`;
        writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
        renameSync(temp, this.file);
        this.#value = value;
    }
}

/** The same thing asked for, maybe with another key. */
export function sameRequest(a: SshSubject, b: SshSubject): boolean {
    return (['deviceId', 'kind', 'server', 'user', 'namespace'] as const).every(field => a[field] === b[field]);
}

export function sameSubject(a: SshSubject, b: SshSubject): boolean {
    return a.key === b.key && sameRequest(a, b);
}
