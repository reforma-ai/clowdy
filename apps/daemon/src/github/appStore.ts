import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const appTokenSchema = z.object({
    accessToken: z.string().min(1).max(4096),
    refreshToken: z.string().min(1).max(4096),
    expiresAt: z.number().finite().positive(),
    refreshExpiresAt: z.number().finite().positive(),
});
export type AppToken = z.infer<typeof appTokenSchema>;

/** Daemon-private backend; never put this record in protocol responses or process environments */
export interface AppTokenStore {
    read(): Promise<AppToken | null>;
    write(token: AppToken): Promise<void>;
    clear(): Promise<void>;
}

/**
 * Local and remote POSIX daemon storage, under a private daemon-owned directory.
 * Protects against other OS users, not programs running as the daemon's OS user.
 * Windows callers must provide an OS credential-vault backend instead.
 * One service instance owns the store; sharing it across daemon processes is unsupported.
 */
export class PrivateFileAppTokenStore implements AppTokenStore {
    constructor(private readonly directory: string) {}

    private async prepare() {
        if (process.platform === 'win32' || !process.getuid) throw new Error('GitHub secure storage unavailable');
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const stat = await lstat(this.directory);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
            throw new Error('GitHub credential directory is not private');
        }
    }

    async read() {
        await this.prepare();
        try {
            const file = await open(
                join(this.directory, 'tokens.json'),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            );
            try {
                const stat = await file.stat();
                if (
                    !stat.isFile() ||
                    stat.uid !== process.getuid!() ||
                    (stat.mode & 0o077) !== 0 ||
                    stat.size > 16384
                ) {
                    throw new Error('GitHub credential file is not private');
                }
                return appTokenSchema.parse(JSON.parse(await file.readFile('utf8')));
            } finally {
                await file.close();
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw new Error('GitHub credentials unavailable');
        }
    }

    async write(token: AppToken) {
        await this.prepare();
        const temporary = join(this.directory, `${randomUUID()}.tmp`);
        try {
            const file = await open(temporary, 'wx', 0o600);
            try {
                await file.writeFile(JSON.stringify(appTokenSchema.parse(token)));
                await file.sync();
            } finally {
                await file.close();
            }
            await rename(temporary, join(this.directory, 'tokens.json'));
        } finally {
            await unlink(temporary).catch(() => {});
        }
    }

    async clear() {
        await this.prepare();
        await unlink(join(this.directory, 'tokens.json')).catch(error => {
            if (error.code !== 'ENOENT') throw new Error('GitHub credentials could not be removed');
        });
    }
}
