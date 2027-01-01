import { VISIBLE_DOT_FOLDERS } from '@clowdy/protocol';

/**
 * The hidden files, which the tree shows only when asked to (`TreeLayout.showHidden`): every name that starts with a dot, as on macOS and Linux (a Windows folder has them too),
 * and `node_modules`. Nothing is left out for good. Top-level project doc dot-folders (`VISIBLE_HIDDEN_PATHS`) stay visible even while hidden files are off.
 */
export const HIDDEN_GLOBS = ['**/.*', '**/node_modules'];

/** Top-level dot folders that stay visible in the Files tree while hidden files are off (`.briefback`, `.clowdy`, `.specify`, `.kiro`). */
export const VISIBLE_HIDDEN_PATHS = VISIBLE_DOT_FOLDERS;

const visibleDotFolders = new Set(VISIBLE_HIDDEN_PATHS);

/** Whether a path (relative, with `/`) is a hidden file, or lies in a hidden folder: the same rules as `HIDDEN_GLOBS` and `VISIBLE_HIDDEN_PATHS`, for what is listed without the tree. */
export function isHiddenPath(path: string): boolean {
    return path
        .split('/')
        .some(
            (name, index) =>
                name === 'node_modules' || (name.startsWith('.') && !(index === 0 && visibleDotFolders.has(name)))
        );
}
