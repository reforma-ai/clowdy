import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Keeps what a person typed into an agent's Environment (an API key, the endpoint of a coding plan) unreadable in `agents.json`: AES-256-GCM, each value
 * on its own, `enc:v1:` and the base64 of the nonce, the tag and the cipher text. The key is 32 random bytes in a file of its own (`agents.key`, mode 0600, made
 * by the first value that is sealed) beside it. That guards the file against being read by eye, pasted, mailed or grepped, and against a copy of the file
 * without the key. It does not guard against a program running as the same user, which can read both files: the daemon has to open the values itself.
 */
export class SecretBox {
    constructor(private readonly keyFile: string) {}

    /** The value as the file keeps it. Throws when the key cannot be made or read, so a save that would leave the value plain fails instead. */
    seal(value: string): string {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv('aes-256-gcm', this.#key(true), iv);
        const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);

        return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    }

    /** The value as the person typed it. A value that was never sealed (a file written by hand, or before this existed) is returned as it is; one that cannot be opened is `undefined`. */
    open(value: string): string | undefined {
        if (!value.startsWith(PREFIX)) {
            return value;
        }

        try {
            const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
            const decipher = createDecipheriv('aes-256-gcm', this.#key(false), raw.subarray(0, IV_BYTES));

            decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));

            return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString(
                'utf8'
            );
        } catch {
            return undefined;
        }
    }

    #key(create: boolean): Buffer {
        try {
            return this.#read();
        } catch (error) {
            if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
        }

        try {
            writeFileSync(this.keyFile, randomBytes(KEY_BYTES), { mode: 0o600, flag: 'wx' });
        } catch (error) {
            // Another writer made it between the read and here: theirs is the key.
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }

        return this.#read();
    }

    #read(): Buffer {
        const key = readFileSync(this.keyFile);

        if (key.length !== KEY_BYTES) {
            throw new Error(`${this.keyFile} is not a key of ${KEY_BYTES} bytes`);
        }

        return key;
    }
}
