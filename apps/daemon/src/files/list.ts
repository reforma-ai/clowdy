import { execFile } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { VISIBLE_DOT_FOLDERS } from '@clowdy/protocol';

import { gitReadSignal } from '../domain/git';
import { inheritedEnv } from '../process/env';

const run = promisify(execFile);

/** `git ls-files` prints this much for the biggest repositories; a larger answer is a sign something else is wrong. */
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

/** Without git, a walk stops here: a project folder with more files than this is not one a person mentions files of. */
const MAX_WALKED = 50_000;
const MAX_DEPTH = 12;
const NEVER_WALKED = new Set(['.git', 'node_modules']);

async function git(cwd: string, signal: AbortSignal | undefined, ...args: string[]): Promise<string[]> {
    const { stdout } = await run('git', ['ls-files', '-z', ...args], {
        cwd,
        env: inheritedEnv(),
        maxBuffer: MAX_GIT_OUTPUT,
        timeout: GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        signal,
        windowsHide: true,
    });

    return stdout.split('\0').filter(Boolean);
}

/**
 * Tracked files and new files git does not ignore, less the ones deleted from the folder. A submodule or a repository
 * nested in the folder is one entry, a folder (git prints the second with a trailing `/`, dropped here). Throws when
 * `cwd` is not a repository or git is missing.
 */
async function gitFiles(cwd: string, signal: AbortSignal | undefined): Promise<string[]> {
    const [present, deleted] = await Promise.all([
        git(cwd, signal, '--cached', '--others', '--exclude-standard'),
        git(cwd, signal, '--deleted'),
    ]);
    const gone = new Set(deleted);

    return present.filter(path => !gone.has(path)).map(path => path.replace(/\/$/, ''));
}

/** Every file below `root`, without following links, for a folder that is not a repository. */
async function walkedFiles(root: string, signal?: AbortSignal): Promise<string[]> {
    const files: string[] = [];
    let level = [''];

    for (let depth = 0; level.length > 0 && depth <= MAX_DEPTH && files.length < MAX_WALKED; depth++) {
        signal?.throwIfAborted();
        const next: string[] = [];

        for (const prefix of level) {
            signal?.throwIfAborted();
            const entries = await readdir(`${root}/${prefix}`, { withFileTypes: true }).catch(() => []);

            for (const entry of entries) {
                if (entry.isDirectory() && !NEVER_WALKED.has(entry.name)) {
                    next.push(`${prefix}${entry.name}/`);
                } else if (entry.isFile()) {
                    files.push(`${prefix}${entry.name}`);
                }
            }
        }

        level = next;
    }

    return files.slice(0, MAX_WALKED);
}

/**
 * Non-hidden files inside top-level visible dot folders (`.briefback`, `.clowdy`, `.specify`, `.kiro`), even when
 * git ignores those folders. Symlinks, `.git`, `node_modules`, and nested dotfiles (such as `.DS_Store` or `.mcp.json`) are skipped.
 */
async function walkedVisibleDotFolders(root: string, signal?: AbortSignal): Promise<string[]> {
    const files: string[] = [];
    let level: string[] = [];

    for (const folder of VISIBLE_DOT_FOLDERS) {
        signal?.throwIfAborted();
        const isDir = await lstat(join(root, folder)).then(
            info => info.isDirectory(),
            () => false
        );

        if (isDir) {
            level.push(`${folder}/`);
        }
    }

    for (let depth = 1; level.length > 0 && depth <= MAX_DEPTH && files.length < MAX_WALKED; depth++) {
        signal?.throwIfAborted();
        const next: string[] = [];

        for (const prefix of level) {
            signal?.throwIfAborted();
            const entries = await readdir(`${root}/${prefix}`, { withFileTypes: true }).catch(() => []);

            for (const entry of entries) {
                if (entry.name.startsWith('.') || NEVER_WALKED.has(entry.name)) {
                    continue;
                }

                if (entry.isDirectory()) {
                    next.push(`${prefix}${entry.name}/`);
                } else if (entry.isFile()) {
                    files.push(`${prefix}${entry.name}`);
                }
            }
        }

        level = next;
    }

    return files.slice(0, MAX_WALKED);
}

/** A name with a line break or another control character cannot be written into a one-line message as a mention. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what it looks for
const HAS_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/**
 * The files of a project folder, as paths relative to it with `/` separators: what git tracks and does not ignore
 * (plus files in visible doc dot-folders such as `.briefback` and `.clowdy` even when gitignored), or, outside a
 * repository, what a walk finds. No name a message cannot carry.
 */
export async function listProjectFiles(
    root: string,
    signal: AbortSignal | undefined = gitReadSignal()
): Promise<string[]> {
    const files = await gitFiles(root, signal).then(
        async tracked => {
            const extra = await walkedVisibleDotFolders(root, signal);
            return extra.length > 0 ? [...new Set([...tracked, ...extra])] : tracked;
        },
        error => {
            if (signal?.aborted) throw error;
            return walkedFiles(root, signal);
        }
    );

    return files.filter(path => !HAS_CONTROL_CHARACTER.test(path));
}
