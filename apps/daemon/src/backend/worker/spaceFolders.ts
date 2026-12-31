import { lstat, mkdir, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DIFFERENT_REPOSITORY, folderNames, repositoryIdentityOf } from '@clowdy/protocol';

import { getProject, getProjectByFolders, listProjects } from '../../db/projects';
import { canonicalMissingAware } from '../../domain/projects';
import { conflict, invalid } from '../../errors';
import { repositoryName } from '../../git/clone';
import { switchOrigin } from '../../git/origin';
import { isRemoteGitUrl } from '../../workspace-provisioning/gitRemote';
import { isEmptyFolder, realPath, removeUnusedFolder } from './folderSetup';
import { registeredFolderRoots, spaceProjectsDirectory } from './spaceDirectory';
import { materializeSpaceProject, withSpaceProvisionLock } from './spaceEnsure';

import type {
    Project,
    WorkerSpaceFolderAttachRequest,
    WorkerSpaceFolderAttachResult,
    WorkerSpaceFolderDiscoveryRequest,
    WorkerSpaceFolderDiscoveryResult,
    WorkerSpaceFolderPlace,
    WorkerSpaceFolderPlaceRequest,
    WorkerSpaceFolderPlaceResult,
    WorkerSpaceFolderResetRequest,
    WorkerSpaceFolderResetResult,
} from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { SpaceFolderLink, WorkerStore } from './store';

/** Compare portable identities, never names, credential helpers, includes or URL rewrites. */
export function repositoryIdentity(url: string): string | undefined {
    if (!isRemoteGitUrl(url)) return undefined;
    return repositoryIdentityOf(url);
}

async function directory(path: string): Promise<string | undefined> {
    if (!isAbsolute(path) || path.includes('\0')) return undefined;
    try {
        const canonical = await realpath(path);
        return (await stat(canonical)).isDirectory() ? canonical : undefined;
    } catch {
        return undefined;
    }
}

async function makeFolder(path: string): Promise<string> {
    if (!isAbsolute(path) || path.includes('\0')) throw invalid('Choose an absolute folder path');
    try {
        await mkdir(path, { recursive: true });
        return await realpath(path);
    } catch {
        throw invalid(`Couldn't make ${path}`);
    }
}

async function smallFile(path: string): Promise<string> {
    // Git config is data here. Never run Git, follow includes, or invoke a configured program.
    const info = await lstat(path);
    if (!info.isFile() || info.size > 256 * 1024) throw new Error('Unsupported Git metadata');
    return readFile(path, 'utf8');
}

/** Reads only the checkout's own metadata; a gitfile/commondir identifies linked worktrees of one clone. */
async function repository(path: string): Promise<{ identity?: string; common: string; primary: string } | undefined> {
    try {
        const marker = join(path, '.git');
        const info = await lstat(marker);
        let gitDir: string;
        if (info.isDirectory()) gitDir = await realpath(marker);
        else {
            const pointer = /^gitdir: (.+)\s*$/.exec(await smallFile(marker));
            if (!pointer) return undefined;
            gitDir = await realpath(resolve(path, pointer[1].trim()));
        }
        let common = gitDir;
        try {
            common = await realpath(resolve(gitDir, (await smallFile(join(gitDir, 'commondir'))).trim()));
        } catch {
            // A primary checkout has no commondir.
        }
        const config = await smallFile(join(common, 'config'));
        let origin = false;
        let url: string | undefined;
        for (const line of config.split(/\r?\n/)) {
            const section = /^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/.exec(line);
            if (section) origin = /^remote\s+"origin"$/i.test(section[1]);
            else if (origin) {
                const value = /^\s*url\s*=\s*(.*?)\s*$/i.exec(line)?.[1];
                if (value) {
                    // Ordinary quoted values are allowed, escapes and inline comments are not guessed.
                    url = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
                }
            }
        }
        let primary = path;
        if (basename(common) === '.git') {
            const root = await directory(dirname(common));
            if (root && (await realpath(join(root, '.git'))) === common) primary = root;
        }
        // A login in the address of this checkout says nothing of which repository it is.
        const address = url?.replace(/^(https:\/\/)[^/?#]*@/i, '$1');
        return { identity: address ? repositoryIdentity(address) : undefined, common, primary };
    } catch {
        return undefined;
    }
}

/** When the clone was last committed to, checked out or pulled. The index says nothing: a mere `git status` writes it. */
const lastUsed = (common: string): Promise<number> =>
    stat(join(common, 'logs', 'HEAD')).then(
        info => info.mtimeMs,
        () => 0
    );

/** Directories skipped anywhere in the home walk: dependency trees, caches and OS internals. */
const SKIP_ANY_DEPTH = new Set([
    'node_modules',
    'vendor',
    'library',
    'appdata',
    'applications',
    '$recycle.bin',
    '__pycache__',
    'pods',
    'deriveddata',
    'carthage',
    'bower_components',
]);

/**
 * Top-level directories under the home folder skipped during auto-discovery:
 * OS media/system folders (avoids macOS Apple Music / Photos TCC prompts while keeping Desktop/Documents/Downloads),
 * other coding agent workspace roots, cloud drives, VMs, and language/runtime caches.
 */
const SKIP_HOME_ROOT = new Set([
    // OS media and system folders
    'music',
    'pictures',
    'movies',
    'videos',
    'public',
    'sites',
    'favorites',
    'links',
    'saved games',
    'searches',
    'contacts',
    '3d objects',
    'mail',
    'trash',
    // Other coding agent and orchestrator folders
    'orca',
    'orca-workspaces',
    'orca-worktrees',
    'conductor',
    'superset',
    'paradev',
    'crystal',
    'nimbalyst',
    'emdash',
    'emdash-worktrees',
    // Cloud storage, VMs, media apps, and runtime caches
    'dropbox',
    'onedrive',
    'google drive',
    'icloud drive',
    'box',
    'creative cloud files',
    'megasync',
    'parallels',
    'virtualbox vms',
    'vmware',
    'orbstack',
    'utm',
    'calibre library',
    'zotero',
    'steam',
    'games',
    'postman',
    'go',
    'anaconda3',
    'miniconda3',
    'miniforge3',
    'mambaforge',
    'snap',
]);

/** macOS package bundles that appear as directories on disk and must never be walked into. */
const SKIP_BUNDLE_EXTENSIONS = [
    '.app',
    '.photoslibrary',
    '.musiclibrary',
    '.tvlibrary',
    '.photoboothlibrary',
    '.imovielibrary',
    '.fcpbundle',
    '.aplibrary',
    '.framework',
    '.bundle',
    '.pkg',
    '.kext',
    '.plugin',
    '.xcarchive',
    '.xcodeproj',
    '.xcworkspace',
    '.playground',
];

function shouldSkipDirectory(name: string, depth: number): boolean {
    if (name.startsWith('.')) return true;
    const lower = name.toLowerCase();
    if (SKIP_ANY_DEPTH.has(lower)) return true;
    if (depth === 0 && SKIP_HOME_ROOT.has(lower)) return true;
    return SKIP_BUNDLE_EXTENSIONS.some(extension => lower.endsWith(extension));
}

const within = (path: string, root: string) => {
    const rel = relative(root, path);
    return !rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Options are a test seam for temporary homes; HTTP callers can never choose scan roots or budgets. */
export interface SpaceFolderDiscoveryOptions {
    home?: string;
    maxDirectories?: number;
    maxDepth?: number;
    maxEntries?: number;
    maxMilliseconds?: number;
    /** Authenticated enrollment selected by a tunneled client. */
    machineId?: string;
}

type WalkedAnswer = { projectId: string | undefined; paths: readonly string[] };

/** What the walk over the disk found for each folder since the daemon started, often nothing. Every request has its own `WorkerSpaceFolders`, so the answers go with the store. */
const walked = new WeakMap<WorkerStore, Map<string, WalkedAnswer>>();

/** In-flight home-walk placement per Space, so overlapping calls reuse its result instead of walking simultaneously. */
const walking = new WeakMap<WorkerStore, Map<string, Promise<void>>>();

function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.finally(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        });
    });
}

export class WorkerSpaceFolders {
    constructor(
        private readonly services: Services,
        private readonly worker: WorkerStore,
        private readonly options: SpaceFolderDiscoveryOptions = {}
    ) {}

    private membership(backendId: string, machineId = this.options.machineId) {
        const membership = this.worker.membership(backendId);
        if (!membership) throw invalid('This computer is not paired with that backend');
        if (machineId && membership.machineId !== machineId) throw conflict('The machine pairing changed; try again');
        return membership;
    }

    private validate(input: WorkerSpaceFolderDiscoveryRequest): void {
        this.membership(input.backendId);
        if (new Set(input.folders.map(folder => folder.id)).size !== input.folders.length) {
            throw invalid('Choose each Space folder only once');
        }
        for (const folder of input.folders) {
            if (folder.git && !repositoryIdentity(folder.git.url)) throw invalid('Unsupported repository address');
        }
    }

    async discover(
        input: WorkerSpaceFolderDiscoveryRequest,
        signal?: AbortSignal
    ): Promise<WorkerSpaceFolderDiscoveryResult> {
        this.validate(input);
        signal?.throwIfAborted();
        const links = this.worker.folderLinks(input.backendId, input.spaceId);
        const folders = await Promise.all(
            input.folders.map(async folder => {
                const saved = links.find(link => link.folderId === folder.id);
                const linkedPath = saved && (await directory(saved.rootPath));
                return { folderId: folder.id, ...(linkedPath && { linkedPath }), candidates: [] as string[] };
            })
        );
        const unlinked = input.folders.filter((_, i) => !folders[i].linkedPath);
        const found = await this.search(unlinked, signal);
        this.membership(input.backendId);
        for (const folder of folders) folder.candidates = found.get(folder.folderId) ?? [];
        return { folders };
    }

    /**
     * The checkouts of each folder's repository on this machine, by folder ID, the last used one first. Folders without a repository are not looked for. Without `walksHome` only the
     * folders this machine knows already and `paths` are read, which takes no time.
     */
    private async search(
        folders: WorkerSpaceFolderDiscoveryRequest['folders'],
        signal?: AbortSignal,
        { walksHome = true, paths = [] }: { walksHome?: boolean; paths?: readonly string[] } = {}
    ): Promise<Map<string, string[]>> {
        const identities = new Map(
            folders.flatMap(folder => (folder.git ? [[folder.id, repositoryIdentity(folder.git.url)!] as const] : []))
        );
        const wanted = new Set(identities.values());
        if (!wanted.size) return new Map();

        const { config } = this.services;
        const excluded = await Promise.all(
            [config.workspacesDir, config.dataDir].map(async path => (await directory(path)) ?? resolve(path))
        );
        const allowed = (path: string) => !excluded.some(root => within(path, root));
        const found = new Map<string, Map<string, string>>();
        const seen = new Map<string, boolean>();
        const inspect = async (path: string): Promise<boolean> => {
            signal?.throwIfAborted();
            if (!allowed(path)) return false;
            const cached = seen.get(path);
            if (cached !== undefined) return cached;
            const repo = await repository(path);
            const isRepo = Boolean(repo);
            seen.set(path, isRepo);
            if (!repo?.identity || !wanted.has(repo.identity)) return isRepo;
            const candidates = found.get(repo.identity) ?? new Map<string, string>();
            candidates.set(repo.common, allowed(repo.primary) ? repo.primary : path);
            found.set(repo.identity, candidates);
            return true;
        };
        const knownRoots = new Set([
            ...paths,
            ...this.worker.knownFolderRoots(),
            ...listProjects(this.services.store.db).flatMap(project => project.folders.map(folder => folder.path)),
        ]);
        for (const root of knownRoots) {
            const path = await directory(root);
            if (path) await inspect(path);
        }
        const home = walksHome ? await directory(this.options.home ?? homedir()) : undefined;
        const queue = home ? [{ path: home, depth: 0 }] : [];
        const deadline = Date.now() + (this.options.maxMilliseconds ?? 5000);
        let entries = 0;
        for (let i = 0; i < queue.length && i < (this.options.maxDirectories ?? 12000); i++) {
            signal?.throwIfAborted();
            if (Date.now() >= deadline || entries >= (this.options.maxEntries ?? 100000)) break;
            const { path, depth } = queue[i];
            if (!allowed(path)) continue;
            const isRepo = await inspect(path);
            if ((depth > 0 && isRepo) || depth >= (this.options.maxDepth ?? 6)) continue;
            try {
                const dir = await opendir(path);
                for await (const entry of dir) {
                    signal?.throwIfAborted();
                    if (++entries >= (this.options.maxEntries ?? 100000) || Date.now() >= deadline) break;
                    if (entry.isDirectory() && !shouldSkipDirectory(entry.name, depth)) {
                        queue.push({ path: join(path, entry.name), depth: depth + 1 });
                    }
                }
            } catch (error) {
                signal?.throwIfAborted();
                // Inaccessible directories do not prevent discovery elsewhere.
                if (error instanceof Error && error.name === 'AbortError') throw error;
            }
        }
        const ordered = new Map<string, string[]>();
        for (const [identity, copies] of found) {
            const used = await Promise.all(
                [...copies].map(async ([common, path]) => ({ path, at: await lastUsed(common) }))
            );
            used.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1));
            ordered.set(
                identity,
                used.map(({ path }) => path)
            );
        }
        return new Map([...identities].map(([id, identity]) => [id, [...(ordered.get(identity) ?? [])]] as const));
    }

    async attach(input: WorkerSpaceFolderAttachRequest, signal?: AbortSignal): Promise<WorkerSpaceFolderAttachResult> {
        this.validate(input);
        if (!input.folders.length) throw invalid('Choose at least one folder to connect');
        const membership = this.membership(input.backendId);
        return withSpaceProvisionLock(input.backendId, membership.machineId, input.spaceId, () =>
            this.connect(input, membership.machineId, signal)
        );
    }

    /** An explicit choice of the default path, so later discovery cannot substitute a different checkout. */
    async reset(input: WorkerSpaceFolderResetRequest, signal?: AbortSignal): Promise<WorkerSpaceFolderResetResult> {
        this.validate(input);
        const {
            backendId,
            spaceId,
            folders: [folder],
        } = input;
        const { machineId } = this.membership(backendId);
        if (!folder.git) throw invalid('Only a repository can be reset to its default folder');
        const git = folder.git;
        return withSpaceProvisionLock(backendId, machineId, spaceId, async () => {
            signal?.throwIfAborted();
            this.membership(backendId, machineId);
            const projectId = this.worker.projectOf(backendId, spaceId);
            const project = projectId && getProject(this.services.store.db, projectId);
            const from = canonicalMissingAware(folder.previousPath);
            const links = this.worker.folderLinks(backendId, spaceId);
            if (
                !project ||
                !project.folders.some(({ path }) => path === folder.previousPath) ||
                (await this.match(input, links, project)).get(folder.id) !== from
            )
                throw conflict('The folder binding changed; reopen the Space folders and try again');
            if (this.isCloning(from)) throw conflict('A repository is being cloned into this folder');

            const parent = spaceProjectsDirectory(this.services, this.worker, input);
            const name = folderNameFor(folder);
            const currentName = basename(from);
            const atDefault =
                dirname(from) === parent &&
                (currentName === name ||
                    (currentName.startsWith(`${name}-`) && /^\d+$/.test(currentName.slice(name.length + 1))));
            const identities = formerRepositories(git);
            identities.add(repositoryIdentity(git.url)!);
            const path = atDefault
                ? from
                : await this.freePath(
                      parent,
                      folder,
                      new Set(registeredFolderRoots(this.services, this.worker)),
                      async candidate => {
                          const identity = (await repository(candidate))?.identity;
                          return identity !== undefined && identities.has(identity);
                      }
                  );
            const attached = await this.connect(
                { ...input, folders: [{ ...folder, path, create: true }], reset: true },
                machineId,
                signal
            );
            return { ...attached, path: canonicalMissingAware(path) };
        });
    }

    private isCloning(path: string): boolean {
        return this.services.gitClone.activePaths.some(active => within(active, path) || within(path, active));
    }

    /**
     * The folder a path chosen for a Space folder stands for. With `create` it may have no files yet: a missing or empty one is taken as it is, and one with other files gets a
     * folder of the repository in it, as a clone does.
     */
    private async destination(
        folder: WorkerSpaceFolderAttachRequest['folders'][number],
        savedDirectory: string | undefined,
        exact = false
    ): Promise<string> {
        const wanted = folder.git && repositoryIdentity(folder.git.url);
        // A clone of a former address is of this folder as well: placing switches it.
        const former = folder.git ? formerRepositories(folder.git) : new Set<string>();
        const holds = async (path: string) => {
            const repo = await repository(path);
            if (!wanted || repo?.identity === wanted || (repo?.identity && former.has(repo.identity))) return true;
            if (repo || !folder.create)
                throw conflict('The selected folder does not match this repository', { reason: DIFFERENT_REPOSITORY });
            return isEmptyFolder(path) === true;
        };
        const path = await directory(folder.path);
        if (!path) {
            if (!folder.create) throw invalid('Choose an existing absolute folder path');
            return makeFolder(folder.path);
        }
        if (exact && path !== folder.path) throw conflict('The default path changed; try again');
        // Exact saved bindings may be non-Git directories. New Git bindings must match the cloud identity.
        if (savedDirectory === path || (await holds(path))) return path;
        if (exact) throw conflict('The default path changed; try again');

        const inside = join(path, folderNameFor(folder));
        const existing = await directory(inside);
        if (!existing) return makeFolder(inside);
        if (await holds(existing)) return existing;
        throw conflict(`${inside} already exists and is not an empty folder`);
    }

    /** Connects the folders. The caller holds the Space lock. */
    private async connect(
        input: Omit<WorkerSpaceFolderAttachRequest, 'folders'> & {
            folders: (WorkerSpaceFolderAttachRequest['folders'][number] & Partial<Pick<SpaceFolderLink, 'origin'>>)[];
            reset?: true;
        },
        machineId: string,
        signal?: AbortSignal
    ): Promise<WorkerSpaceFolderAttachResult> {
        signal?.throwIfAborted();
        this.membership(input.backendId, machineId);
        const saved = new Map<string, { root: string; directory?: string; origin: SpaceFolderLink['origin'] }>();
        const ownerByRoot = new Map<string, string | null>();
        for (const { folderId, rootPath, origin } of this.worker.folderLinks(input.backendId, input.spaceId)) {
            const existing = await directory(rootPath);
            const root = existing ?? (isAbsolute(rootPath) ? canonicalMissingAware(rootPath) : rootPath);
            saved.set(folderId, { root, directory: existing, origin });
            ownerByRoot.set(root, ownerByRoot.has(root) ? null : folderId);
        }
        const claimedByAnother = (root: string, folderId: string) => {
            const owner = ownerByRoot.get(root);
            return owner !== undefined && owner !== folderId;
        };
        const roots = new Set<string>();
        const selected = [];
        for (const folder of input.folders) {
            const previous = saved.get(folder.id);
            if (
                input.reset &&
                (this.isCloning(folder.path) || (folder.previousPath && this.isCloning(folder.previousPath)))
            )
                throw conflict('A repository is being cloned into this folder');
            const path = await this.destination(folder, previous?.directory, input.reset);
            if (roots.has(path) || claimedByAnother(path, folder.id)) {
                throw conflict('The selected path is already bound to another Space folder');
            }
            roots.add(path);
            selected.push({
                folderId: folder.id,
                rootPath: path,
                previousPath: folder.previousPath,
                savedPath: previous?.root,
                origin: folder.origin ?? null,
                gitUrl: folder.git?.url ?? null,
            });
        }
        signal?.throwIfAborted();
        this.membership(input.backendId, machineId);
        const projectId = this.worker.projectOf(input.backendId, input.spaceId);
        const currentFolders = (projectId && getProject(this.services.store.db, projectId)?.folders) || [];
        const projectFolderByRoot = new Map<string, string | null>();
        for (const folder of currentFolders) {
            const root = canonicalMissingAware(folder.path);
            projectFolderByRoot.set(root, projectFolderByRoot.has(root) ? null : folder.id);
        }
        const claimedPaths = new Set<string>();
        const relocated = new Map<string, string>();
        for (const { folderId, rootPath, previousPath, savedPath } of selected) {
            const priorRoot = previousPath === undefined ? savedPath : canonicalMissingAware(previousPath);
            if (!priorRoot) continue;
            const previousFolder = projectFolderByRoot.get(priorRoot);
            const nativeId =
                previousPath === undefined
                    ? previousFolder
                    : currentFolders.find(folder => folder.path === previousPath)?.id;
            if (
                (previousPath !== undefined && !nativeId) ||
                previousFolder === null ||
                claimedByAnother(priorRoot, folderId) ||
                claimedPaths.has(priorRoot) ||
                (priorRoot !== rootPath && roots.has(priorRoot))
            ) {
                throw conflict('The folder binding changed; reopen the Space folders and try again');
            }
            claimedPaths.add(priorRoot);
            if (nativeId && (previousPath ?? priorRoot) !== rootPath) relocated.set(nativeId, rootPath);
        }
        // Keep all unrelated saved bindings, including paths no longer available on disk. A folder the user took out of the project stays out.
        for (const [folderId, { root, directory }] of saved) {
            if (projectId && currentFolders.length && !projectFolderByRoot.has(root)) continue;
            if (directory && !selected.some(item => item.folderId === folderId)) roots.add(directory);
        }
        const project = await materializeSpaceProject(
            this.services,
            this.worker,
            input.backendId,
            input.spaceId,
            input.spaceName,
            [...roots],
            relocated
        );
        this.membership(input.backendId, machineId);
        for (const { folderId, rootPath, origin, gitUrl } of selected) {
            this.worker.mapFolder(input.backendId, input.spaceId, folderId, rootPath, { origin, gitUrl });
            const previous = saved.get(folderId);
            if (!input.reset && previous?.origin === 'placed' && previous.root !== rootPath)
                removeUnusedFolder(previous.root);
        }
        return { projectId: project.id };
    }

    place(input: WorkerSpaceFolderPlaceRequest, signal?: AbortSignal): Promise<WorkerSpaceFolderPlaceResult> {
        return this.placeFolders(input, { signal });
    }

    private async placeFolders(
        input: WorkerSpaceFolderPlaceRequest,
        { signal, isPartial = false }: { signal?: AbortSignal; isPartial?: boolean }
    ): Promise<WorkerSpaceFolderPlaceResult> {
        this.validate(input);
        const { machineId } = this.membership(input.backendId);
        const { backendId, spaceId } = input;
        // First, so a clone of a former address counts as the folder's own below.
        const { switched, failed } = await this.switchOrigins(input, machineId, isPartial, signal);
        /** The folders that can still turn out to be on the disk: the ones with no place, and empty ones made for them before. */
        const open = (links: readonly SpaceFolderLink[], matched?: ReadonlyMap<string, string>) =>
            input.folders.filter(folder => {
                const link = links.find(item => item.folderId === folder.id);
                if (link) {
                    return (
                        link.origin === 'placed' &&
                        !this.isCloning(link.rootPath) &&
                        isEmptyFolder(link.rootPath) === true
                    );
                }
                return !matched?.has(folder.id);
            });
        const answers = walked.get(this.worker) ?? new Map<string, WalkedAnswer>();
        walked.set(this.worker, answers);
        const activeWalks = walking.get(this.worker) ?? new Map<string, Promise<void>>();
        walking.set(this.worker, activeWalks);
        const spaceKey = JSON.stringify([backendId, spaceId]);
        const searchKey = ({ id, git }: (typeof input.folders)[number]) =>
            JSON.stringify([backendId, spaceId, id, git && repositoryIdentity(git.url)]);

        let releaseWalk: (() => void) | undefined;
        let walkToken: Promise<void> | undefined;
        try {
            let wanted: WorkerSpaceFolderPlaceRequest['folders'];
            let walksHome: boolean;
            for (;;) {
                const placedIn = this.worker.projectOf(backendId, spaceId);
                const existingProject = placedIn ? getProject(this.services.store.db, placedIn) : undefined;
                const known = this.worker.folderLinks(backendId, spaceId);
                const preMatched = await this.match(input, known, existingProject);
                wanted = open(known, preMatched);
                const isSearched = (folder: (typeof input.folders)[number]) => {
                    if (!existingProject) return false;
                    const answer = answers.get(searchKey(folder));
                    return answer !== undefined && answer.projectId === existingProject.id;
                };
                // One walk over the disk is enough for a folder. A Space that was taken off this machine and comes back is looked for again.
                walksHome = wanted.some(folder => folder.git && !isSearched(folder));
                if (!walksHome) break;
                const pending = activeWalks.get(spaceKey);
                if (pending) {
                    await awaitWithAbort(pending, signal);
                    continue;
                }
                walkToken = new Promise<void>(resolve => {
                    releaseWalk = resolve;
                });
                activeWalks.set(spaceKey, walkToken);
                break;
            }
            // The walk takes seconds, so it runs before the lock; what it says is checked again under it.
            const paths = wanted.flatMap(folder => answers.get(searchKey(folder))?.paths ?? []);
            const found = await this.search(wanted, signal, { walksHome, paths });

            return await withSpaceProvisionLock(backendId, machineId, spaceId, async () => {
                signal?.throwIfAborted();
                this.membership(backendId, machineId);
                const links = this.worker.folderLinks(backendId, spaceId);
                const projectId = this.worker.projectOf(backendId, spaceId);
                const project = projectId ? getProject(this.services.store.db, projectId) : undefined;
                const matched = await this.match(input, links, project);
                const movable = new Set(open(links).map(folder => folder.id));
                /** The folders this Space has already: another copy of the same repository is no choice for its other folders. */
                const own = new Set([
                    ...links.map(link => realPath(link.rootPath)),
                    ...(project?.folders ?? []).map(({ path }) => realPath(path)),
                ]);
                const taken = new Set([
                    ...this.worker.knownFolderRoots().map(realPath),
                    ...listProjects(this.services.store.db).flatMap(item =>
                        item.folders.map(({ path }) => realPath(path))
                    ),
                ]);
                const known = new Set([...links.map(link => realPath(link.rootPath)), ...matched.values()]);
                /** A folder of the project is gone from the disk, and it may be any of the Space's folders that have none. */
                const hasUnknownGone = (project?.folders ?? []).some(
                    ({ path }) => !known.has(realPath(path)) && isEmptyFolder(path) === undefined
                );
                const localNames = folderNames(project?.folders ?? []);
                const names = new Map(project?.folders.map(({ path }, index) => [realPath(path), localNames[index]]));
                const result = new Map<string, WorkerSpaceFolderPlace>();
                type Connected = Parameters<WorkerSpaceFolders['connect']>[0]['folders'][number];
                const added: Connected[] = [];
                const moved: Connected[] = [];
                let spaceDirectory: string | undefined;

                for (const folder of input.folders) {
                    const gitUrl = folder.git?.url ?? null;
                    const link = links.find(item => item.folderId === folder.id);
                    const linked = link && realPath(link.rootPath);
                    const path = matched.get(folder.id);
                    // A copy that another Space works in is offered and never taken without asking.
                    const candidates = (found.get(folder.id) ?? []).filter(item => !own.has(item));
                    const free = candidates.find(item => !taken.has(item));
                    const choices = !free && candidates.length > 0 && { candidates };
                    const origin = link?.origin && link.origin !== 'own' && { origin: link.origin };

                    if (path !== undefined) {
                        result.set(folder.id, { folderId: folder.id, path, ...origin, ...choices });
                        if (link && movable.has(folder.id) && free) {
                            moved.push({ ...folder, path: free, origin: 'found' });
                            taken.add(free);
                            own.add(free);
                        }
                        // The repository of a link follows the Space, and a link follows a folder the user moved by other means. A folder that is gone gets one, to clone it again, and
                        // so does one the Space calls something else: once it is gone, nothing but the link tells which folder it was.
                        else if (
                            link
                                ? link.gitUrl !== gitUrl || linked !== path
                                : gitUrl && (names.get(path) !== folder.name || !(await directory(path)))
                        )
                            this.worker.mapFolder(backendId, spaceId, folder.id, path, {
                                origin: link ? link.origin : 'own',
                                gitUrl,
                            });
                        continue;
                    }
                    // Taken out of the Space here, or perhaps an old name of a folder this machine gave the Space, or one that is gone and that nothing tells: only the user brings it in.
                    if (project && (link || (folder.git ? hasUnknownGone : hasLocalFolders(project, links)))) {
                        result.set(folder.id, { folderId: folder.id, ...choices });
                        continue;
                    }
                    const kept = link && !(free && movable.has(folder.id)) && (await directory(link.rootPath));
                    const next = kept
                        ? { path: kept, origin: link.origin === 'own' ? null : link.origin }
                        : free
                          ? { path: free, origin: 'found' as const }
                          : {
                                path: await this.freePath(
                                    (spaceDirectory ??= spaceProjectsDirectory(this.services, this.worker, input)),
                                    folder,
                                    taken
                                ),
                                origin: 'placed' as const,
                                create: true as const,
                            };
                    taken.add(next.path);
                    own.add(next.path);
                    added.push({ ...folder, ...next });
                    result.set(folder.id, {
                        folderId: folder.id,
                        path: next.path,
                        ...(next.origin && { origin: next.origin }),
                        ...choices,
                    });
                }
                const connectedTo = added.length
                    ? (await this.connect({ ...input, folders: added }, machineId, signal)).projectId
                    : project?.id;
                for (const folder of moved) {
                    try {
                        await this.connect({ ...input, folders: [folder] }, machineId, signal);
                        result.set(folder.id, { folderId: folder.id, path: folder.path, origin: 'found' });
                    } catch (error) {
                        // An agent works in the empty folder: it stays the place until the next look.
                        signal?.throwIfAborted();
                        console.warn(`[clowdy] a Space folder could not move to ${folder.path}:`, error);
                    }
                }

                // No two projects have the same set of folders, so a copy that would make this one the twin of another cannot be chosen.
                const connected = connectedTo ? getProject(this.services.store.db, connectedTo) : undefined;
                const canChoose = (path: string | undefined, candidate: string) => {
                    const roots = (connected?.folders ?? []).map(item => item.path);
                    const own = path && realPath(path);
                    const next = [...roots.filter(root => realPath(root) !== own), candidate];
                    const twin = getProjectByFolders(this.services.store.db, next);
                    return !twin || twin.id === connected?.id;
                };
                for (const [id, { candidates, ...place }] of result) {
                    const choices = candidates?.filter(candidate => canChoose(place.path, candidate));
                    result.set(id, { ...place, ...(choices?.length && { candidates: choices }) });
                }

                if (walksHome) {
                    for (const folder of wanted) {
                        answers.set(searchKey(folder), {
                            projectId: connectedTo,
                            paths: found.get(folder.id) ?? [],
                        });
                    }
                }

                // The client finds the folder in the project by its path, which a project may keep with the links of the file system in it.
                const registered = new Map(connected?.folders.map(({ path }) => [realPath(path), path] as const));
                return {
                    ...(connectedTo && { projectId: connectedTo }),
                    folders: input.folders.map(folder => {
                        const place = {
                            ...result.get(folder.id)!,
                            ...(switched.has(folder.id) && { switched: true as const }),
                            ...(failed.has(folder.id) && { switchFailed: true as const }),
                        };
                        return place.path
                            ? { ...place, path: registered.get(realPath(place.path)) ?? place.path }
                            : place;
                    }),
                };
            });
        } finally {
            if (walkToken && activeWalks.get(spaceKey) === walkToken) activeWalks.delete(spaceKey);
            releaseWalk?.();
        }
    }

    /**
     * The repository of a folder moved to another address: its clone here follows, linked or not. One that cannot be changed now stays as it is, and the next look tries again.
     * With `isPartial` the Space may have folders that `input` does not name.
     */
    private async switchOrigins(
        input: WorkerSpaceFolderPlaceRequest,
        machineId: string,
        isPartial: boolean,
        signal?: AbortSignal
    ): Promise<{ switched: ReadonlySet<string>; failed: ReadonlySet<string> }> {
        const { backendId, spaceId } = input;
        const switched = new Set<string>();
        const failed = new Set<string>();
        const moved = input.folders.flatMap(({ id, name, git }) =>
            git?.previous?.length ? [{ id, name, url: git.url, former: formerRepositories(git) }] : []
        );
        if (!moved.length) return { switched, failed };
        /** Another folder of the Space has the repository or had it, so a clone without a link may be of that one. */
        const isContested = (id: string, identity: string) =>
            isPartial ||
            input.folders.some(
                other =>
                    other.id !== id &&
                    other.git &&
                    (repositoryIdentity(other.git.url) === identity || formerRepositories(other.git).has(identity))
            );
        await withSpaceProvisionLock(backendId, machineId, spaceId, async () => {
            signal?.throwIfAborted();
            this.membership(backendId, machineId);
            const links = this.worker.folderLinks(backendId, spaceId);
            const linked = new Set(links.map(link => realPath(link.rootPath)));
            const projectId = this.worker.projectOf(backendId, spaceId);
            const project = projectId ? getProject(this.services.store.db, projectId) : undefined;
            const names = folderNames(project?.folders ?? []);
            const local = await Promise.all(
                (project?.folders ?? []).map(async ({ path }, index) => ({
                    path: realPath(path),
                    name: names[index],
                    identity: (await repository(path))?.identity,
                }))
            );
            for (const { id, name, url, former } of moved) {
                const link = links.find(item => item.folderId === id);
                const clones = local.filter(
                    ({ path, identity }) =>
                        identity !== undefined &&
                        former.has(identity) &&
                        (link ? realPath(link.rootPath) === path : !linked.has(path))
                );
                const named = clones.filter(clone => clone.name === name);
                const [only] = clones;
                const isCertain = clones.length === 1 && (link || !isContested(id, only!.identity!));
                const clone = isCertain ? only : named.length === 1 ? named[0] : undefined;
                if (!clone) continue;
                // Linked also when the change fails: the clone is this folder's, or it would get an empty one beside it.
                const follow = () => {
                    linked.add(clone.path);
                    this.worker.mapFolder(backendId, spaceId, id, clone.path, {
                        origin: link ? link.origin : 'own',
                        gitUrl: url,
                    });
                };
                try {
                    const { environment } = this.services.gitRemote;
                    const stop = signal ?? new AbortController().signal;
                    if (!(await switchOrigin(clone.path, { url, former }, environment, stop))) continue;
                } catch (error) {
                    signal?.throwIfAborted();
                    console.warn(`[clowdy] origin of ${clone.path} could not be changed:`, error);
                    failed.add(id);
                    follow();
                    continue;
                }
                switched.add(id);
                follow();
            }
        });
        return { switched, failed };
    }

    /**
     * Places the folders a run is about to work in. A Space made on this machine has checkouts that no cloud folder is linked to: they are linked here, or the run would get
     * a clone of its own beside them. A checkout that is gone from the disk gets an empty folder in its place, to clone it again.
     */
    async placeForRun(input: WorkerSpaceFolderPlaceRequest): Promise<void> {
        const { backendId, spaceId } = input;
        const places = (await this.placeFolders(input, { isPartial: true })).folders;
        for (const { id, git } of input.folders) {
            const path = places.find(place => place.folderId === id)?.path;
            if (!git || !path) continue;
            const isLinked = () => this.worker.folderLinks(backendId, spaceId).some(link => link.folderId === id);
            if (isLinked()) {
                if (!(await directory(path))) await makeFolder(path);
                continue;
            }
            const isCheckout = (await repository(path))?.identity === repositoryIdentity(git.url);
            if (isCheckout && !isLinked())
                this.worker.mapFolder(backendId, spaceId, id, realPath(path), { origin: 'own', gitUrl: git.url });
        }
    }

    /** Which folder of the Space's project each cloud folder is: the linked one, else the one with its repository, else the one with its name. */
    private async match(
        { folders }: WorkerSpaceFolderPlaceRequest,
        links: readonly SpaceFolderLink[],
        project: Project | undefined
    ): Promise<Map<string, string>> {
        const matched = new Map<string, string>();
        if (!project) return matched;
        const names = folderNames(project.folders);
        /** Of the Space's folders that were not asked for. */
        const others = new Set(
            links.filter(link => !folders.some(({ id }) => id === link.folderId)).map(link => realPath(link.rootPath))
        );
        const local = await Promise.all(
            project.folders.map(async ({ path }, index) => ({
                path: realPath(path),
                name: names[index]!,
                identity: (await repository(path))?.identity,
            }))
        );
        const pass = (is: (folder: (typeof folders)[number], item: (typeof local)[number]) => boolean) => {
            for (const folder of folders) {
                if (matched.has(folder.id)) continue;
                const free = local.filter(
                    item => !others.has(item.path) && ![...matched.values()].includes(item.path) && is(folder, item)
                );
                if (free.length === 1) matched.set(folder.id, free[0]!.path);
            }
        };
        const identityOf = (folder: (typeof folders)[number]) => folder.git && repositoryIdentity(folder.git.url);

        pass((folder, item) =>
            links.some(link => link.folderId === folder.id && realPath(link.rootPath) === item.path)
        );
        pass((folder, item) => item.identity !== undefined && identityOf(folder) === item.identity);
        pass((folder, item) => folder.name === item.name && (!item.identity || !folder.git));
        return matched;
    }

    /** A missing or empty folder in the Space's directory, numbered when others are in the way. */
    private async freePath(
        spaceDirectory: string,
        folder: WorkerSpaceFolderPlaceRequest['folders'][number],
        taken: ReadonlySet<string>,
        acceptsCheckout?: (path: string) => Promise<boolean>
    ): Promise<string> {
        const name = folderNameFor(folder);
        for (let count = 1; ; count++) {
            if (this.services.gitClone.activePaths.some(active => within(spaceDirectory, active)))
                throw conflict('A repository is being cloned into the Space directory');
            const path = join(spaceDirectory, count === 1 ? name : `${name}-${count}`);
            if (taken.has(path) || this.isCloning(path)) continue;
            const isFree = await lstat(path).then(
                async info =>
                    info.isDirectory() && (isEmptyFolder(path) === true || (await acceptsCheckout?.(path)) === true),
                error => {
                    if (error.code === 'ENOENT') return true;
                    throw invalid(`Couldn't read ${path}`);
                }
            );
            if (isFree && !this.isCloning(path)) return path;
        }
    }
}

/** A folder of the project that this machine gave the Space, linked or not: the Space was made on this machine, and a cloud name without a folder may be an old name of one. */
function hasLocalFolders(project: Project, links: readonly SpaceFolderLink[]): boolean {
    const linked = new Set(links.filter(link => link.origin !== 'own').map(link => realPath(link.rootPath)));
    return project.folders.some(folder => !linked.has(realPath(folder.path)));
}

/** The repositories a folder had before, without the one it has now. */
function formerRepositories({ url, previous = [] }: { url: string; previous?: readonly string[] }): Set<string> {
    const former = new Set(previous.flatMap(address => repositoryIdentity(address) ?? []));
    former.delete(repositoryIdentity(url)!);
    return former;
}

/** The folder on the disk for a cloud folder: named after its repository, else after itself. */
function folderNameFor({ name, git }: { name: string; git: { url: string } | null }): string {
    const own = [...name.replace(/[<>:"/\\|?*]/g, '-')]
        .filter(character => character >= ' ' && character !== '\u007f')
        .join('')
        .replace(/^\.+|[. ]+$/g, '');
    return (git && repositoryName(git.url)) || own || 'folder';
}
