import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

import type { Stats } from 'node:fs';

// A comparison that cannot finish safely must keep the shadowing warning.
const MAX_ENTRIES = 2000;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_DEPTH = 32;
// A file may be replaced after lstat: do not follow a link or block opening a FIFO.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function unchanged(a: Stats, b: Stats): boolean {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mode === b.mode &&
        a.size === b.size &&
        a.mtimeMs === b.mtimeMs &&
        a.ctimeMs === b.ctimeMs
    );
}

/** Compare all names, file bytes and executable bits. Links and special files are deliberately uncertain. */
export function equalSkillFolders(left: string, right: string): boolean {
    let entries = 0;
    let bytes = 0;

    function names(path: string): string[] {
        const directory = opendirSync(path);
        const result: string[] = [];
        try {
            for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
                if (++entries > MAX_ENTRIES * 2) throw new Error('Too many entries');
                result.push(entry.name);
            }
        } finally {
            directory.closeSync();
        }
        return result.sort();
    }

    function compare(a: string, b: string, depth: number): boolean {
        if (depth > MAX_DEPTH) return false;
        const first = lstatSync(a);
        const second = lstatSync(b);
        if ((first.mode & 0o111) !== (second.mode & 0o111)) return false;
        if (first.isDirectory() && second.isDirectory()) {
            const firstNames = names(a);
            const secondNames = names(b);
            if (firstNames.length !== secondNames.length || firstNames.some((name, i) => name !== secondNames[i]))
                return false;
            for (const name of firstNames) {
                if (!compare(join(a, name), join(b, name), depth + 1)) return false;
            }
            return unchanged(first, lstatSync(a)) && unchanged(second, lstatSync(b));
        }
        if (!first.isFile() || !second.isFile() || first.size !== second.size) return false;
        bytes += first.size;
        if (bytes > MAX_BYTES) return false;
        const fdA = openSync(a, READ_FLAGS);
        try {
            const fdB = openSync(b, READ_FLAGS);
            try {
                if (!unchanged(first, fstatSync(fdA)) || !unchanged(second, fstatSync(fdB))) return false;
                const bufferA = Buffer.alloc(64 * 1024);
                const bufferB = Buffer.alloc(64 * 1024);
                for (let offset = 0; offset < first.size; offset += bufferA.length) {
                    const length = Math.min(bufferA.length, first.size - offset);
                    if (
                        readSync(fdA, bufferA, 0, length, offset) !== length ||
                        readSync(fdB, bufferB, 0, length, offset) !== length ||
                        !bufferA.subarray(0, length).equals(bufferB.subarray(0, length))
                    )
                        return false;
                }
                return (
                    unchanged(first, fstatSync(fdA)) &&
                    unchanged(second, fstatSync(fdB)) &&
                    unchanged(first, lstatSync(a)) &&
                    unchanged(second, lstatSync(b))
                );
            } finally {
                closeSync(fdB);
            }
        } finally {
            closeSync(fdA);
        }
    }

    try {
        return compare(left, right, 0);
    } catch {
        return false;
    }
}
