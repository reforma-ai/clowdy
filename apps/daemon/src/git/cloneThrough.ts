import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { conflict } from '../errors';
import { CLONE_PREFIX, clearJunk, isJunk } from '../fs/junk';

/** How often a move is tried again when Windows still holds a file that was just written (a virus scanner, the indexer). */
const MOVE_TRIES = 10;
const MOVE_WAIT_MS = 100;

async function move(from: string, to: string): Promise<void> {
    for (let tries = 1; ; tries++) {
        try {
            return renameSync(from, to);
        } catch (error) {
            const { code } = error as NodeJS.ErrnoException;
            if (tries === MOVE_TRIES || process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code!))
                throw error;
            await Bun.sleep(MOVE_WAIT_MS);
        }
    }
}

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Clones into `folder`, which is there and empty, through a folder of the clone's own inside it: `run` gets that one, and what it made is moved out once it is done, `.git` last. So
 * `folder` is no repository until all of it is there, and a clone that fails takes away only its own files, never what somebody put in `folder` meanwhile.
 */
export async function cloneThrough<T>(folder: string, run: (temporary: string) => Promise<T>): Promise<T> {
    clearJunk(folder);
    const temporary = mkdtempSync(join(folder, CLONE_PREFIX));
    const moved: string[] = [];

    try {
        const result = await run(temporary);
        const names = readdirSync(temporary).sort((a, b) => Number(a === '.git') - Number(b === '.git'));
        const inTheWay = names.find(name => !isJunk(name) && isThere(join(folder, name)));

        if (inTheWay !== undefined)
            throw conflict(`${join(folder, inTheWay)} was made while the repository was being cloned`);

        try {
            for (const name of names) {
                if (isJunk(name)) rmSync(join(folder, name), { force: true });
                await move(join(temporary, name), join(folder, name));
                moved.push(name);
            }
        } catch {
            for (const name of moved.reverse()) await move(join(folder, name), join(temporary, name));
            throw conflict(`Couldn't move the repository into ${folder}`);
        }

        return result;
    } finally {
        // What is left is junk to the next clone, which clears it.
        await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
}
