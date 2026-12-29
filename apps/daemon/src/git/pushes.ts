import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { gitDirsOf } from './lastFetch';

/** A branch of `origin` that this computer moved. */
export interface Push {
    branch: string;
    commit: string;
    /** What the branch was before; nothing when `origin` did not have it. */
    before?: string;
    /** When, to the second. */
    at: number;
}

/** What is read of the end of a journal: some hundred entries. */
const TAIL_BYTES = 32_000;
const PUSHED = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) .*> (\d+) [+-]\d{4}\tupdate by push$/;

/**
 * The last push of each branch from `since` on, the oldest first. Git writes a line in the journal of a remote branch when a push moved it, so this knows of every push of any worktree,
 * also one that a script made. A push of a tag moves no branch and is not here.
 */
export async function pushesSince(cwd: string, since: number): Promise<Push[]> {
    const dirs = await gitDirsOf(cwd);
    if (!dirs) return [];

    const root = join(dirs.common, 'logs', 'refs', 'remotes', 'origin');
    const files = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
    const from = Math.floor(since / 1000) * 1000;
    const pushes = await Promise.all(
        files
            .filter(file => file.isFile() && file.name !== 'HEAD')
            .map(async file => {
                const path = join(file.parentPath, file.name);
                const info = await stat(path).catch(() => undefined);
                if (!info || info.mtimeMs < from) return undefined;

                const push = (await tailOf(path, info.size))
                    .split('\n')
                    .map(line => PUSHED.exec(line))
                    .findLast(match => match !== null);
                const at = Number(push?.[3]) * 1000;

                return push?.[2] && at >= from
                    ? {
                          branch: path.slice(root.length + 1).replaceAll('\\', '/'),
                          commit: push[2],
                          ...(!/^0+$/.test(push[1]!) && { before: push[1] }),
                          at,
                      }
                    : undefined;
            })
    );

    return pushes.filter(push => push !== undefined).sort((a, b) => a.at - b.at);
}

async function tailOf(path: string, size: number): Promise<string> {
    const file = await open(path).catch(() => undefined);
    if (!file) return '';

    try {
        const start = Math.max(0, size - TAIL_BYTES);
        const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);

        return buffer.toString('utf8', 0, bytesRead);
    } catch {
        return '';
    } finally {
        await file.close();
    }
}
