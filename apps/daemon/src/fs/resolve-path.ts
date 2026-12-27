import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import { isSafeRelativePath } from '@clowdy/protocol';

import { invalid } from '../errors';
import { isBelow } from './paths';

import type { ResolvedPath } from '@clowdy/protocol';

/** Resolves a written path on this daemon's host; no contents are read. */
export async function resolveWrittenPath(
    root: string,
    written: string,
    options?: { confineToRoot?: boolean }
): Promise<ResolvedPath> {
    if (written.length > 4096 || written.includes('\0')) throw invalid('The path is invalid');
    if (options?.confineToRoot) {
        if (
            !isSafeRelativePath(written, { allowEmpty: true }) ||
            written.includes('\\') ||
            /^~(?:\/|$)/.test(written) ||
            written.includes(':')
        ) {
            throw invalid('The path is invalid');
        }
    }

    const homePath = written === '~' || written.startsWith('~/') || (sep === '\\' && written.startsWith('~\\'));
    const path = homePath ? resolve(homedir(), written.slice(2)) : resolve(root, written);
    // A missing or inaccessible place is not evidence that the named path is missing.
    const realRoot = await realpath(root);

    try {
        const real = await realpath(path);
        const inside = isBelow(realRoot, real, { allowSelf: true });
        if (options?.confineToRoot && !inside) throw invalid('The path is outside the project folder');
        const info = await stat(real);

        return {
            path,
            kind: info.isDirectory() ? 'directory' : 'file',
            relative: inside ? relative(realRoot, real).split(sep).join('/') : null,
        };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (code === 'ENOENT' || code === 'ENOTDIR') return { path, kind: null, relative: null };
        throw error;
    }
}
