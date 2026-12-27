import { existsSync, lstatSync, mkdirSync, opendirSync, realpathSync, renameSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { pathKey, placeOf } from '../domain/workspaces';
import { conflict, invalid, unavailable } from '../errors';
import { isJunk } from '../fs/junk';
import { isBelow } from '../fs/paths';
import { disconnectedTransport } from '../github/gitTransport';
import { type CloneFallbackOptions, CloneOutput, type CloneStep, cloneWithFallbacks } from './cloneEngine';
import { cloneThrough } from './cloneThrough';
import { WriteEnvironment } from './writeEnv';

import type { GitCloneRequest, GitCloneTarget } from '@clowdy/protocol';
import type { GitNetwork } from '../github/gitTransport';

export { CloneOutput, type CloneStep };

/** A clone of a large repository over a slow line takes a while; past this a clone that is still going is a hung one, and it is stopped and cleaned up. */
export const CLONE_TIMEOUT_MS = 30 * 60_000;

/** The least time between two progress steps of one phase that are not its last: git prints a line at every percent, which a window does not need. */
const STEP_INTERVAL_MS = 100;

/** The most lines of what git printed besides its progress that are kept: only one of them is ever shown. */
const MAX_KEPT_LINES = 200;

// biome-ignore lint/suspicious/noControlCharactersInRegex: an address or a path with a control character is refused
const CONTROL = /[\x00-\x1f\x7f]/;

/** A name that cannot be the folder of a repository on every system the app runs on. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a name with a control character is not a folder name
const NOT_A_NAME = /[\x00-\x1f\x7f<>"|?*]/;

/** `scheme://...`: the forms git takes over the network and `file://`. */
const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** `[user@]host:path`: the short form of ssh. A single letter before the colon is a drive of Windows, and `x::y` is a remote helper (`ext::` runs a command), which is never taken. */
const SHORT_SSH = /^(?:[^@/\s]+@)?[^/:\s@]{2,}:(?!:)/;

/** What is wrong with an address that cannot be cloned from, in words for the person; nothing when it can. The address itself is never part of the words. */
function addressProblem(address: string): string | undefined {
    if (address === '') return 'Enter the address of the repository';

    if (CONTROL.test(address)) return 'The address has a control character';

    if (address.startsWith('-')) return 'The address cannot start with a dash';

    if (/^ext::/i.test(address)) return 'The ext transport is not allowed';

    if (!SCHEME_URL.test(address) && !SHORT_SSH.test(address) && !isAbsolute(address))
        return 'Use the full address of the repository or an absolute path';

    return undefined;
}

/**
 * The name of the folder a repository is cloned into: the last part of its address (split on `/`, `\` and `:`) without `.git`, which is where git names it too. Nothing for an address
 * that names no repository (`https://host`, `host:`), and for a name that cannot be a folder's.
 */
export function repositoryName(address: string): string | undefined {
    const text = address.trim().replace(/[/\\]+$/, '');
    const path = SCHEME_URL.test(text) ? text.replace(SCHEME_URL, '').split('/').slice(1).join('/') : text;
    const name = (path.split(/[/\\:]/).pop() ?? '').replace(/\.git$/i, '');

    return name === '' || name === '.' || name === '..' || NOT_A_NAME.test(name) ? undefined : name;
}

/** Whether a folder has nothing of the person's in it: reading stops at the first such entry, not after the whole listing of a folder with thousands. */
function isEmpty(path: string): boolean {
    const folder = opendirSync(path);

    try {
        for (let entry = folder.readSync(); entry; entry = folder.readSync()) if (!isJunk(entry.name)) return false;

        return true;
    } finally {
        folder.closeSync();
    }
}

type Look = 'missing' | 'empty' | 'holds' | 'file' | 'inside a file' | 'unreadable';

/** What is at `path`: nothing, an empty folder, a folder with something in it, a file, a place below a file, or something that cannot be looked at. A link is what it leads to. */
function look(path: string): Look {
    try {
        return statSync(path).isDirectory() ? (isEmpty(path) ? 'empty' : 'holds') : 'file';
    } catch (error) {
        const { code } = error as { code?: string };

        return code === 'ENOENT' ? 'missing' : code === 'ENOTDIR' ? 'inside a file' : 'unreadable';
    }
}

/** Why a clone cannot go to a path that looks like this; nothing when it can. */
function refusal(path: string, found: Look): string | undefined {
    switch (found) {
        case 'holds':
            return `${path} already exists and is not an empty folder`;
        case 'file':
            return `${path} is a file`;
        case 'inside a file':
            return `A parent of ${path} is a file`;
        case 'unreadable':
            return `Can't read ${path}`;
        default:
            return undefined;
    }
}

/** The ancestors of `path` that are not there yet, the shallowest first, then `path` itself. */
function missingFrom(path: string): string[] {
    const missing: string[] = [];

    for (let dir = path; look(dir) === 'missing'; dir = dirname(dir)) {
        missing.unshift(dir);

        if (dirname(dir) === dir) break;
    }

    return missing;
}

/** Takes away the folders a clone made, deepest first and only while each is empty: something else in one is not the clone's to remove. Nothing here throws. */
function removeMade(made: string[]): void {
    for (const dir of [...made].reverse()) {
        try {
            rmdirSync(dir);
        } catch {
            // Something else is in it, or it is gone.
        }
    }
}

/**
 * Makes the folders that are not there yet one at a time, so a folder somebody made meanwhile is seen (`EEXIST`) and never taken for the clone's own; answers the ones it made. A folder
 * that cannot be made leaves none of the ones made before it.
 */
function makeFolders(path: string): string[] {
    const made: string[] = [];

    try {
        for (const dir of missingFrom(path)) {
            mkdirSync(dir);
            made.push(dir);
        }
    } catch (error) {
        removeMade(made);

        const { code } = error as { code?: string };

        throw conflict(
            code === 'EEXIST'
                ? `${path} was made while the clone started`
                : code === 'EACCES' || code === 'EPERM'
                  ? `No permission to make ${path}`
                  : `Couldn't make ${path}`
        );
    }

    return made;
}

/** Renames a folder with files in it out of the way of a clone, to the first free `<path>-old`, `<path>-old-2`…; answers the new place. */
function moveAside(path: string): string {
    for (let count = 1; ; count++) {
        const aside = count === 1 ? `${path}-old` : `${path}-old-${count}`;

        if (existsSync(aside)) continue;

        try {
            renameSync(path, aside);
        } catch {
            throw conflict(`Couldn't move the files in ${path} aside`);
        }

        return aside;
    }
}

/** Puts back what `moveAside` moved. When something else is in its place by now, the person is told where the files are, whatever ended the clone. */
function putBack(aside: string, path: string): void {
    try {
        if (look(path) === 'missing') return renameSync(aside, path);
    } catch {
        // Told below.
    }

    throw conflict(`The clone didn't finish, and the files of ${path} are in ${aside}`);
}

export interface GitCloneOptions {
    /** Where a clone goes when the person chose no folder: the folder of a project that has none. */
    projectsDir: string;
    environment?: WriteEnvironment;
    timeoutMs?: number;
    /** Takes the folder for the clone, or refuses it, right before the clone starts; the answer lets it go. */
    reserve?: (path: string, options: { movesAside: boolean }) => () => void;
    /** The transport of the clone: a GitHub.com address clones with the GitHub App's access to that repository only. */
    network?: GitNetwork;
    /** Optional fallback chain (connected GitHub App, signed-in gh or glab CLI, public HTTPS). */
    fallbacks?: CloneFallbackOptions;
}

/**
 * Clones a repository into a new folder (`POST /v1/git/clone`, with `GET /v1/git/clone-target` to say where first). It is the person's own `git` with their configuration and the write
 * environment (`WriteEnvironment`: no prompt for a password or for an ssh host key), as the fetch and the push are, no shell and the address after `--`: `git -c protocol.ext.allow=never
 * clone --progress --no-recurse-submodules -- <address> <a folder of its own in path>`, so the default branch is checked out, with no submodules and no shallow clone. An address that starts with `-`, has a control
 * character, is not a full address or an absolute path, or is the `ext::` transport is `invalid`; so is a path that is not absolute.
 *
 * The folder is settled before git runs and git is given a folder that is there: a path that is not an empty folder is `conflict` (nothing is touched), a path that is not there is made, with
 * the parents it needs, by the clone itself. With `moveAside` a folder with files is renamed first and put back when the clone fails. Git works in a folder of its own inside it (`cloneThrough`), so what the clone made is exactly what it takes away when it fails, when the request is closed (`signal`), when the daemon stops and at
 * `CLONE_TIMEOUT_MS`: its own folder and the ones it made on the way, never an empty folder it was given or what came into it meanwhile, and only once git is gone. A path that is being cloned into, or is
 * above or below one that is, is `conflict`. A credential in the address (`user:token@`) is never in a step, an error or a log: the failure is git's first useful line without it (`shownLine`).
 */
export class GitClone {
    readonly environment: WriteEnvironment;
    readonly fallbacks: CloneFallbackOptions | undefined;
    readonly #projectsDir: string;
    readonly #timeoutMs: number;
    readonly #network: GitNetwork;
    readonly #reserve: NonNullable<GitCloneOptions['reserve']>;
    readonly #stopper = new AbortController();
    /** The real places of the clones that are going on. */
    readonly #running = new Set<string>();
    readonly #active = new Set<Promise<string>>();

    constructor({
        projectsDir,
        environment = new WriteEnvironment(),
        timeoutMs = CLONE_TIMEOUT_MS,
        network = disconnectedTransport(),
        fallbacks,
        reserve = () => () => undefined,
    }: GitCloneOptions) {
        this.#projectsDir = projectsDir;
        this.environment = environment;
        this.#timeoutMs = timeoutMs;
        this.#network = network;
        this.fallbacks = fallbacks;
        this.#reserve = reserve;
    }

    get activePaths(): readonly string[] {
        return [...this.#running];
    }

    /** Ends the clones that are going on and refuses new ones. It answers when each has taken away what it made, which the daemon waits for before it exits. */
    async stop(): Promise<void> {
        this.#stopper.abort();

        await Promise.allSettled([...this.#active]);
    }

    /**
     * `GET /v1/git/clone-target`: where a clone of `address` would go. A folder the person chose is the repository itself when it is not there or is empty (what "clone into this folder" means), and
     * holds it in `<folder>/<name>` when it has anything in it. The projects folder (no `folder`) is never the repository: it is where repositories go, so it is always `<projects>/<name>`.
     */
    target(address: string, folder?: string): GitCloneTarget {
        const chosen = folder !== undefined && folder.trim() !== '';
        const given = chosen ? folder : this.#projectsDir;

        if (!isAbsolute(given) || CONTROL.test(given)) throw invalid('The folder must be an absolute path');

        const root = resolve(given);
        const text = address.trim();
        const name = addressProblem(text) === undefined ? repositoryName(text) : undefined;
        const found = look(root);

        if (found === 'file' || found === 'inside a file' || found === 'unreadable')
            return { folder: root, ...(name !== undefined && { path: root }), blocked: refusal(root, found) as string };

        if (chosen && found !== 'holds') return { folder: root, ...(name !== undefined && { path: root }) };

        if (name === undefined) return { folder: root };

        const path = join(root, name);
        const blocked = refusal(path, look(path));

        return { folder: root, path, ...(blocked !== undefined && { blocked }) };
    }

    /**
     * `POST /v1/git/clone`: clones into `request.path` and answers its real path. `progress` gets the steps of git's own phases. `signal` is the request: when it fires git is stopped and what it made
     * is taken away (the answer is then `unavailable`, though nobody is left to read it).
     */
    async clone(request: GitCloneRequest, progress: (step: CloneStep) => void, signal: AbortSignal): Promise<string> {
        if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');

        const address = request.url.trim();
        const problem = addressProblem(address);

        if (problem !== undefined) throw invalid(problem);

        if (!isAbsolute(request.path) || CONTROL.test(request.path))
            throw invalid('The folder must be an absolute path');

        const path = resolve(request.path);

        // Nothing awaits between the checks and the claim, so two clones to one path cannot both pass.
        const key = pathKey(placeOf(path));

        for (const other of this.#running) {
            if (isBelow(other, key, { allowSelf: true }) || isBelow(key, other))
                throw conflict(`${path} is already being cloned into`);
        }

        const found = look(path);
        const movesAside = found === 'holds' && request.moveAside === true;
        const problemWithPath = movesAside ? undefined : refusal(path, found);

        if (problemWithPath !== undefined) throw conflict(problemWithPath);

        // A repository is never what is in the way: the folder is in use, and its history may be nowhere else.
        if (movesAside && existsSync(join(path, '.git'))) throw conflict(`${path} is already a repository`);

        // Only the link would move, and the clone would go beside the folder it leads to.
        if (movesAside && lstatSync(path).isSymbolicLink())
            throw conflict(`${path} is a link. Choose the folder it leads to`);

        const release = this.#reserve(path, { movesAside });

        this.#running.add(key);

        const work = this.#cloneInto(address, path, movesAside, progress, signal);

        this.#active.add(work);

        try {
            return await work;
        } finally {
            this.#active.delete(work);
            this.#running.delete(key);
            release();
        }
    }

    /** The clone itself, in `path` that is claimed and was checked: it makes the folders, runs git and takes away what it made unless git finished. */
    async #cloneInto(
        address: string,
        path: string,
        movesAside: boolean,
        progress: (step: CloneStep) => void,
        signal: AbortSignal
    ): Promise<string> {
        const aside = movesAside ? moveAside(path) : undefined;

        if (aside !== undefined) progress({ label: 'Moved the other files', movedTo: aside });

        let made: string[] = [];
        let kept = false;

        try {
            made = makeFolders(path);

            await cloneThrough(path, async temporary => {
                const stopped = AbortSignal.any([signal, this.#stopper.signal]);
                await cloneWithFallbacks({
                    address,
                    cwd: tmpdir(),
                    destination: temporary,
                    environment: this.environment,
                    network: this.#network,
                    timeoutMs: this.#timeoutMs,
                    signal: stopped,
                    onProgress: progress,
                    visiblePath: path,
                    fallbacks: this.fallbacks,
                });

                if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
                if (signal.aborted) throw unavailable('The clone was cancelled');
            });

            const real = realpathSync(path);

            kept = true;

            return real;
        } finally {
            if (!kept) {
                removeMade(made);

                if (aside !== undefined) putBack(aside, path);
            }
        }
    }
}
