import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, parse, relative, resolve, sep } from 'node:path';
import { isSafeRelativePath } from '@clowdy/protocol';

import { invalid } from '../errors';
import { isBelow } from './paths';

import type { ResolvedPath } from '@clowdy/protocol';

/** Folders the machine owner may resolve or download from over a remote tunnel: the current place, home, and system temp. */
export function ownerAllowedRoots(placePath: string): string[] {
    return [placePath, homedir(), tmpdir(), ...(process.platform !== 'win32' ? ['/tmp'] : [])];
}

/** Realpaths of the existing, non-root folders in `roots`, deduplicated. Skips a degenerate filesystem root (`/` or `C:\`). */
export async function resolveAllowedRoots(roots: readonly string[]): Promise<string[]> {
    const resolved: string[] = [];

    for (const root of roots) {
        try {
            const real = await realpath(root);
            if (parse(real).root === real) continue;
            if (!resolved.includes(real)) resolved.push(real);
        } catch {
            // Optional roots (such as /tmp on hosts without it) are ignored when absent.
        }
    }

    return resolved;
}

/** Expands `~` against the daemon's home folder and resolves against `root`; rejects UNC paths and control characters. */
export function expandWrittenPath(root: string, written: string): string {
    if (written.length > 4096 || written.includes('\0') || /^[/\\]{2}/.test(written)) {
        throw invalid('The path is invalid');
    }

    const homePath = written === '~' || written.startsWith('~/') || (sep === '\\' && written.startsWith('~\\'));
    const path = homePath ? resolve(homedir(), written.slice(2)) : resolve(root, written);

    if (/^[/\\]{2}/.test(path)) throw invalid('The path is invalid');
    return path;
}

/** Resolves the deepest existing ancestor of `path` so even a missing target can be checked against `realRoots`. */
async function deepestExistingRealpath(path: string): Promise<string | null> {
    let current = path;

    for (;;) {
        try {
            return await realpath(current);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
            const parent = dirname(current);
            if (parent === current) return null;
            current = parent;
        }
    }
}

/** Resolves a written path on this daemon's host; no contents are read. */
export async function resolveWrittenPath(
    root: string,
    written: string,
    options?: { confineToRoot?: boolean; allowedRoots?: readonly string[] }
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

    const path = options?.allowedRoots
        ? expandWrittenPath(root, written)
        : (() => {
              const homePath =
                  written === '~' || written.startsWith('~/') || (sep === '\\' && written.startsWith('~\\'));
              return homePath ? resolve(homedir(), written.slice(2)) : resolve(root, written);
          })();
    // A missing or inaccessible place is not evidence that the named path is missing.
    const realRoot = await realpath(root);
    const allowedRealRoots = options?.allowedRoots ? await resolveAllowedRoots(options.allowedRoots) : undefined;

    try {
        const real = await realpath(path);
        const inside = isBelow(realRoot, real, { allowSelf: true });
        if (options?.confineToRoot && !inside) throw invalid('The path is outside the project folder');
        if (allowedRealRoots && !allowedRealRoots.some(allowed => isBelow(allowed, real, { allowSelf: true }))) {
            throw invalid('The path is outside the allowed folders');
        }
        const info = await stat(real);

        return {
            path,
            kind: info.isDirectory() ? 'directory' : 'file',
            relative: inside ? relative(realRoot, real).split(sep).join('/') : null,
        };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (code === 'ENOENT' || code === 'ENOTDIR') {
            if (allowedRealRoots) {
                const ancestor = await deepestExistingRealpath(path);
                if (!ancestor || !allowedRealRoots.some(allowed => isBelow(allowed, ancestor, { allowSelf: true }))) {
                    throw invalid('The path is outside the allowed folders');
                }
            }
            return { path, kind: null, relative: null };
        }
        throw error;
    }
}
