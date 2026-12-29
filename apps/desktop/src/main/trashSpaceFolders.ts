import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { commandSchema, folderNames, ROUTES } from '@clowdy/protocol';

import { folderRemovalMessage } from '../shared/folderRemovalMessage';

import type {
    CommandResult,
    FolderGit,
    FolderRemovalPreview,
    Project,
    ProjectFolder,
    RootSnapshot,
} from '@clowdy/protocol';
import type { AppliedSpaceFolderEdit, DeletedSpaceFolder } from '../shared/spaceFolders';

/** What removing folders from a Space, or deleting it, does to the folders of this computer. */
export interface PreparedFolderRemoval {
    /** The removed folder, or the Space. */
    name: string;
    message?: string;
    home?: string;
    folders: DeletedSpaceFolder[];
    /** `before` runs once everything is checked again and nothing is changed yet; what it throws stops the removal. */
    apply: (trash: boolean, before?: () => Promise<void>) => Promise<AppliedSpaceFolderEdit>;
}

const pathKey = (path: string) => {
    const absolute = resolve(path);
    return process.platform === 'linux' ? absolute : absolute.toLowerCase();
};

function contains(parent: string, child: string): boolean {
    const rest = relative(pathKey(parent), pathKey(child));
    return !isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`);
}

function overlaps(a: string, b: string): boolean {
    return contains(a, b) || contains(b, a);
}

function inUse(path: string, projects: readonly Project[], exceptIds = new Set<string>()): boolean {
    return projects.some(project =>
        project.folders.some(folder => !exceptIds.has(folder.id) && overlaps(folder.path, path))
    );
}

async function identity(path: string) {
    const folder = await lstat(path, { bigint: true });
    if (!folder.isDirectory() || pathKey(await realpath(path)) !== pathKey(path)) {
        throw new Error(m.desktop_settings_trash_folder_changed({ path }));
    }
    return { dev: folder.dev, ino: folder.ino };
}

async function isMissing(path: string): Promise<boolean> {
    return lstat(path).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
    );
}

/** Keeps the response open while the native operation holds the daemon's folder reservations. */
async function readReservedEdit(response: Response) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error(m.desktop_settings_trash_verify_failed());
    const decoder = new TextDecoder();
    let text = '';
    try {
        while (!text.includes('\n')) {
            const { done, value } = await reader.read();
            if (done || text.length > 2_000_000) throw new Error(m.desktop_settings_trash_verify_failed());
            text += decoder.decode(value, { stream: true });
        }
        const result = JSON.parse(text.slice(0, text.indexOf('\n'))) as AppliedSpaceFolderEdit['result'];
        let active = true;
        void reader
            .read()
            .finally(() => {
                active = false;
            })
            .catch(() => undefined);
        return { result, isActive: () => active, release: () => reader.cancel().catch(() => undefined) };
    } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
    }
}

/** Prepares the exact folders shown in the confirmation. Applying it rechecks paths and identities. */
export async function prepareSpaceFolderRemoval(
    input: unknown,
    daemon: { url: string; token: string },
    moveToTrash: (path: string) => Promise<void>,
    appData: string,
    request = fetch
): Promise<PreparedFolderRemoval> {
    const edit = input as { type?: unknown; projectId?: unknown; folders?: unknown; expectedFolders?: unknown } | null;
    if (edit?.type !== 'edit' && edit?.type !== 'delete') throw new Error('Invalid space folder removal');
    const deleteSpace = edit.type === 'delete';
    const parsed = commandSchema.safeParse({
        type: deleteSpace ? 'project.delete' : 'project.update',
        requestId: randomUUID(),
        projectId: edit?.projectId,
        folders: edit?.folders,
        expectedFolders: edit?.expectedFolders,
    });
    if (
        !parsed.success ||
        (parsed.data.type !== 'project.update' && parsed.data.type !== 'project.delete') ||
        (parsed.data.type === 'project.update' && !parsed.data.folders) ||
        !parsed.data.expectedFolders
    ) {
        throw new Error('Invalid space folder edit');
    }
    const command = parsed.data;
    const expected = parsed.data.expectedFolders;
    const replacement = command.type === 'project.update' ? (command.folders ?? []) : [];
    const send = (route: string, body?: unknown, signal = AbortSignal.timeout(20_000)) =>
        request(new URL(route, daemon.url), {
            ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
            headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
            redirect: 'error',
            signal,
        });
    const read = async <T>(route: string): Promise<T> => {
        const response = await send(route);
        if (!response.ok) throw new Error(m.desktop_settings_trash_verify_failed());
        return (await response.json()) as T;
    };

    const readExpected = async () => {
        const { projects, home } = await read<RootSnapshot>(ROUTES.snapshot);
        const project = projects.find(project => project.id === command.projectId);
        if (
            !project ||
            project.folders.length !== expected.length ||
            project.folders.some(
                (folder, index) => folder.id !== expected[index]?.id || folder.path !== expected[index]?.path
            )
        ) {
            throw new Error(m.desktop_settings_space_folders_reopen());
        }
        return { projects, project, home };
    };
    const { projects, project, home } = await readExpected();

    const keptIds = new Set(replacement.flatMap(folder => ('id' in folder ? [folder.id] : [])));
    const removed = project.folders.filter(folder => !keptIds.has(folder.id));
    const kept = project.folders.filter(folder => keptIds.has(folder.id));
    if (
        (!deleteSpace && (removed.length !== 1 || !replacement.length)) ||
        replacement.some((folder, index) => !('id' in folder) || 'path' in folder || kept[index]?.id !== folder.id)
    ) {
        throw new Error('The edit must remove a space folder to move it to Trash');
    }

    const archivePreview =
        command.type === 'project.update'
            ? await read<FolderRemovalPreview>(ROUTES.folderRemovalPreview(project.id, removed[0]!.id))
            : undefined;
    if (command.type === 'project.update' && archivePreview) {
        command.folderArchiveToken = archivePreview.archiveToken;
    }

    const canonicalAppData = await realpath(appData).catch(() => appData);
    const removedIds = new Set(removed.map(folder => folder.id));
    const checkPath = async (path: string) => {
        if (
            !isAbsolute(path) ||
            contains(path, homedir()) ||
            overlaps(path, canonicalAppData) ||
            inUse(path, projects, removedIds)
        ) {
            throw new Error(m.daemon_trash_folder_in_use({ path }));
        }
        return { path, ...(await identity(path)) };
    };

    const route = ROUTES.folderTrash(project.id);
    const params = new URLSearchParams({ cascade: 'true' });
    if (!deleteSpace) params.set('folderId', removed[0]!.id);
    const readAvailability = () =>
        read<{ folderIds: string[]; worktrees?: Record<string, string[]> }>(`${route}?${params}`);
    const availability = await readAvailability().catch(() => ({ folderIds: [] as string[], worktrees: undefined }));
    const checked = await Promise.all(
        removed
            .filter(folder => availability.folderIds.includes(folder.id))
            .map(async folder => {
                try {
                    const root = await checkPath(folder.path);
                    const worktrees = availability.worktrees?.[folder.id] ?? [];
                    if (!availability.worktrees) {
                        // Older daemons can only move folders without linked worktrees.
                        const git = await read<FolderGit>(
                            `${ROUTES.projectGit(project.id)}?folderId=${encodeURIComponent(folder.id)}`
                        );
                        if (
                            git.isRepository &&
                            git.worktrees.some(worktree => pathKey(worktree.path) !== pathKey(folder.path))
                        ) {
                            return undefined;
                        }
                    }
                    const children = await Promise.all(worktrees.map(checkPath));
                    const outside = children.filter(child => !contains(root.path, child.path));
                    const ordered = outside.filter(
                        child => !outside.some(parent => parent !== child && contains(parent.path, child.path))
                    );
                    return { folder, root, children, ordered };
                } catch {
                    return undefined;
                }
            })
    );
    const targets = checked.filter(target => target !== undefined);
    const missing = new Set<string>();
    for (const { id, path } of removed) if (await isMissing(path)) missing.add(id);
    const eligibleIds = new Set(targets.map(({ folder }) => folder.id));
    /** What the daemon would refuse, found out before something that cannot be taken back. */
    const recheck = async (trash: boolean) => {
        await readExpected();
        if (!trash) return;
        const latest = await readAvailability();
        const isSame = targets.every(
            ({ folder }) =>
                latest.folderIds.includes(folder.id) &&
                JSON.stringify(latest.worktrees?.[folder.id]) === JSON.stringify(availability.worktrees?.[folder.id])
        );
        if (!isSame) throw new Error(m.desktop_settings_space_folders_reopen());
    };
    const bodyOf = (command: typeof parsed.data) =>
        availability.worktrees
            ? {
                  command,
                  folderIds: [...eligibleIds],
                  worktrees: Object.fromEntries(
                      targets.map(({ folder, children }) => [folder.id, children.map(({ path }) => path)])
                  ),
              }
            : deleteSpace
              ? { command, folderIds: [...eligibleIds] }
              : command;

    const names = folderNames(project.folders);
    const name = deleteSpace ? project.name : (names[project.folders.indexOf(removed[0]!)] ?? removed[0]!.path);
    const message = archivePreview
        ? folderRemovalMessage(archivePreview, removed[0] === project.folders[0] ? kept[0]!.path : undefined)
        : undefined;
    return {
        name,
        message,
        home,
        folders: removed.map(folder => {
            const target = targets.find(target => target.folder.id === folder.id);
            return {
                path: folder.path,
                worktrees: target?.children.map(({ path }) => path) ?? [],
                canTrash: target !== undefined,
                ...(missing.has(folder.id) && { isMissing: true }),
            };
        }),
        apply: async (trash, before) => {
            // The daemon answers a request it has refused with the same refusal, so another try is another request.
            const request = { ...command, requestId: randomUUID() };
            const prepare = async () => {
                if (!before) return;
                await recheck(trash);
                await before();
            };
            if (!trash) {
                await prepare();
                const response = await send(ROUTES.commands, request);
                return { result: (await response.json()) as CommandResult, notTrashed: [] };
            }
            if (!targets.length) throw new Error(m.desktop_settings_trash_verify_failed());
            await Promise.all(
                targets.flatMap(({ root, children }) =>
                    [root, ...children].map(async saved => {
                        const current = await checkPath(saved.path);
                        if (saved.dev !== current.dev || saved.ino !== current.ino) {
                            throw new Error(m.desktop_settings_trash_folder_changed({ path: saved.path }));
                        }
                    })
                )
            );
            await prepare();

            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), 20_000);
            let reserved: Awaited<ReturnType<typeof readReservedEdit>>;
            try {
                const response = await send(ROUTES.folderTrash(project.id), bodyOf(request), abort.signal);
                if (!response.ok) {
                    const result = (await response.json()) as CommandResult;
                    return { result, notTrashed: [] };
                }
                reserved = await readReservedEdit(response);
            } finally {
                clearTimeout(timer);
            }

            const { result, isActive, release } = reserved;
            const notTrashed: string[] = [];
            try {
                if (result.ok) {
                    const move = async ({ path, dev, ino }: Awaited<ReturnType<typeof checkPath>>) => {
                        try {
                            const { projects } = await read<RootSnapshot>(ROUTES.snapshot);
                            if (inUse(path, projects)) throw new Error('The folder is still in use');
                            const latest = await identity(path);
                            if (!isActive() || latest.dev !== dev || latest.ino !== ino) {
                                throw new Error('The folder has changed');
                            }
                            await moveToTrash(resolve(path));
                            return true;
                        } catch {
                            notTrashed.push(path);
                            return false;
                        }
                    };
                    for (const { root, ordered } of targets) {
                        let allMoved = true;
                        for (const child of ordered) {
                            if (!(await move(child))) allMoved = false;
                        }
                        if (allMoved) await move(root);
                        else notTrashed.push(root.path);
                    }
                }
            } finally {
                abort.abort();
                await release();
            }
            return { result, notTrashed };
        },
    };
}
