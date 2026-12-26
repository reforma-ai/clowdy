import { lstat, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DIFFERENT_REPOSITORY } from '@clowdy/protocol';

import { getProject, listProjects } from '../../db/projects';
import { canonicalMissingAware } from '../../domain/projects';
import { conflict, invalid } from '../../errors';
import { isRemoteGitUrl } from '../../workspace-provisioning/gitRemote';
import { materializeSpaceProject, withSpaceProvisionLock } from './spaceEnsure';

import type {
    WorkerSpaceFolderAttachRequest,
    WorkerSpaceFolderAttachResult,
    WorkerSpaceFolderDiscoveryRequest,
    WorkerSpaceFolderDiscoveryResult,
} from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { WorkerStore } from './store';

/** Compare portable identities, never names, credential helpers, includes or URL rewrites. */
export function repositoryIdentity(url: string): string | undefined {
    if (!isRemoteGitUrl(url)) return undefined;
    const scp = /^git@([^:]+):(.+)$/.exec(url);
    const parsed = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : url);
    const defaultPort = parsed.protocol === 'ssh:' ? '22' : '443';
    const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : '';
    const path = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    return path ? `${parsed.hostname.toLowerCase()}${port}/${path}` : undefined;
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
        return { identity: url ? repositoryIdentity(url) : undefined, common, primary };
    } catch {
        return undefined;
    }
}

const SKIP = new Set(['node_modules', 'vendor', 'Library', 'AppData', 'Applications', '$RECYCLE.BIN']);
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
        const wanted = new Set(
            input.folders
                .filter((_, i) => !folders[i].linkedPath)
                .flatMap(folder => (folder.git ? [repositoryIdentity(folder.git.url)!] : []))
        );
        if (!wanted.size) {
            this.membership(input.backendId);
            return { folders };
        }

        const { config } = this.services;
        const excluded = await Promise.all(
            [config.workspacesDir, config.dataDir].map(async path => (await directory(path)) ?? resolve(path))
        );
        const allowed = (path: string) => !excluded.some(root => within(path, root));
        const found = new Map<string, Map<string, string>>();
        const seen = new Set<string>();
        const inspect = async (path: string) => {
            signal?.throwIfAborted();
            if (!allowed(path) || seen.has(path)) return;
            seen.add(path);
            const repo = await repository(path);
            if (!repo?.identity || !wanted.has(repo.identity)) return;
            const candidates = found.get(repo.identity) ?? new Map<string, string>();
            candidates.set(repo.common, allowed(repo.primary) ? repo.primary : path);
            found.set(repo.identity, candidates);
        };
        const knownRoots = new Set([
            ...this.worker.knownFolderRoots(),
            ...listProjects(this.services.store.db).flatMap(project => project.folders.map(folder => folder.path)),
        ]);
        for (const root of knownRoots) {
            const path = await directory(root);
            if (path) await inspect(path);
        }
        const home = await directory(this.options.home ?? homedir());
        const queue = home ? [{ path: home, depth: 0 }] : [];
        const deadline = Date.now() + (this.options.maxMilliseconds ?? 5000);
        let entries = 0;
        for (let i = 0; i < queue.length && i < (this.options.maxDirectories ?? 12000); i++) {
            signal?.throwIfAborted();
            if (Date.now() >= deadline || entries >= (this.options.maxEntries ?? 100000)) break;
            const { path, depth } = queue[i];
            if (!allowed(path)) continue;
            await inspect(path);
            if (depth >= (this.options.maxDepth ?? 6)) continue;
            try {
                const dir = await opendir(path);
                for await (const entry of dir) {
                    signal?.throwIfAborted();
                    if (++entries >= (this.options.maxEntries ?? 100000) || Date.now() >= deadline) break;
                    if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP.has(entry.name)) {
                        queue.push({ path: join(path, entry.name), depth: depth + 1 });
                    }
                }
            } catch (error) {
                signal?.throwIfAborted();
                // Inaccessible directories do not prevent discovery elsewhere.
                if (error instanceof Error && error.name === 'AbortError') throw error;
            }
        }
        this.membership(input.backendId);
        for (let i = 0; i < folders.length; i++) {
            const git = input.folders[i].git;
            if (git && !folders[i].linkedPath) {
                folders[i].candidates = [...(found.get(repositoryIdentity(git.url)!)?.values() ?? [])].sort();
            }
        }
        return { folders };
    }

    async attach(input: WorkerSpaceFolderAttachRequest, signal?: AbortSignal): Promise<WorkerSpaceFolderAttachResult> {
        this.validate(input);
        if (!input.folders.length) throw invalid('Choose at least one folder to connect');
        const membership = this.membership(input.backendId);
        return withSpaceProvisionLock(input.backendId, membership.machineId, input.spaceId, async () => {
            signal?.throwIfAborted();
            this.membership(input.backendId, membership.machineId);
            const saved = new Map<string, { root: string; directory?: string }>();
            const ownerByRoot = new Map<string, string | null>();
            for (const { folderId, rootPath } of this.worker.folderLinks(input.backendId, input.spaceId)) {
                const existing = await directory(rootPath);
                const root = existing ?? (isAbsolute(rootPath) ? canonicalMissingAware(rootPath) : rootPath);
                saved.set(folderId, { root, directory: existing });
                ownerByRoot.set(root, ownerByRoot.has(root) ? null : folderId);
            }
            const claimedByAnother = (root: string, folderId: string) => {
                const owner = ownerByRoot.get(root);
                return owner !== undefined && owner !== folderId;
            };
            const roots = new Set<string>();
            const selected = [];
            for (const folder of input.folders) {
                const path = await directory(folder.path);
                if (!path) throw invalid('Choose an existing absolute folder path');
                if (roots.has(path) || claimedByAnother(path, folder.id)) {
                    throw conflict('The selected path is already bound to another Space folder');
                }
                roots.add(path);
                const previous = saved.get(folder.id);
                // Exact saved bindings may be non-Git directories. New Git bindings must match the cloud identity.
                if (folder.git && previous?.directory !== path) {
                    const repo = await repository(path);
                    if (repo?.identity !== repositoryIdentity(folder.git.url)) {
                        throw conflict('The selected folder does not match this repository', {
                            reason: DIFFERENT_REPOSITORY,
                        });
                    }
                }
                selected.push({
                    folderId: folder.id,
                    rootPath: path,
                    previousPath: folder.previousPath,
                    savedPath: previous?.root,
                });
            }
            signal?.throwIfAborted();
            this.membership(input.backendId, membership.machineId);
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
            // Keep all unrelated saved bindings, including paths no longer available on disk.
            for (const [folderId, { directory }] of saved) {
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
            this.membership(input.backendId, membership.machineId);
            for (const item of selected)
                this.worker.mapFolder(input.backendId, input.spaceId, item.folderId, item.rootPath);
            return { projectId: project.id };
        });
    }
}
