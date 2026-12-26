import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** What a file manager leaves in a folder it only shows. */
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export const isJunk = (name: string): boolean => JUNK.has(name);

export const hasOnlyJunk = (names: readonly string[]): boolean => names.every(isJunk);

/** Git refuses a folder with anything in it, also with what a file manager left. */
export function clearJunk(folder: string): void {
    for (const name of readdirSync(folder)) if (isJunk(name)) rmSync(join(folder, name), { force: true });
}
