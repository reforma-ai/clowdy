import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** What a file manager leaves in a folder it only shows. */
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** The folder a clone works in until it is done (`cloneThrough`). One that is there without a clone was left by a daemon that was killed. */
export const CLONE_PREFIX = '.clowdy-clone-';

export const isJunk = (name: string): boolean => JUNK.has(name) || name.startsWith(CLONE_PREFIX);

export const hasOnlyJunk = (names: readonly string[]): boolean => names.every(isJunk);

/** A clone starts in a folder without anything in it, also without what a file manager or a clone before it left. */
export function clearJunk(folder: string): void {
    for (const name of readdirSync(folder))
        if (isJunk(name)) rmSync(join(folder, name), { recursive: true, force: true });
}
