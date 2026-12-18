import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { commandSchema, folderNames, ROUTES } from '@clowdy/protocol';

import type { CommandResult, FolderGit, Project, ProjectFolder, RootSnapshot } from '@clowdy/protocol';
import type { AppliedSpaceFolderEdit, SpaceFolderTrashResult } from '../shared/spaceFolders';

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

export type FolderRemovalChoice = 'cancel' | 'detach' | 'trash';

export type FolderRemovalPreview =
    | { type: 'edit'; paths: string[]; nextMain: string; currentMain: string; name?: string }
    | { type: 'delete'; name: string; paths: string[]; kept: string[] };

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

/** Applies the local space edit, with a system confirmation before the native operation is authorized. */
export async function trashSpaceFolders(
    input: unknown,
    daemon: { url: string; token: string },
    moveToTrash: (path: string) => Promise<void>,
    appData: string,
    confirm: (preview: FolderRemovalPreview) => Promise<FolderRemovalChoice>,
    { request = fetch, deleteSpace = false }: { request?: typeof fetch; deleteSpace?: boolean } = {}
): Promise<SpaceFolderTrashResult> {
    const edit = input as { projectId?: unknown; folders?: unknown; expectedFolders?: unknown } | null;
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

    const { projects } = await read<RootSnapshot>(ROUTES.snapshot);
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

    const keptIds = new Set(replacement.flatMap(folder => ('id' in folder ? [folder.id] : [])));
    const removed = project.folders.filter(folder => !keptIds.has(folder.id));
    if (!removed.length || replacement.some(folder => 'id' in folder && 'path' in folder)) {
        throw new Error('The edit must remove a space folder to move it to Trash');
    }

    const canonicalAppData = await realpath(appData).catch(() => appData);
    const removedIds = new Set(removed.map(folder => folder.id));
    const checkTarget = async ({ id, path }: ProjectFolder) => {
        if (
            !isAbsolute(path) ||
            contains(path, homedir()) ||
            overlaps(path, canonicalAppData) ||
            inUse(path, projects, removedIds) ||
            replacement.some(folder => 'path' in folder && overlaps(path, folder.path))
        ) {
            throw new Error(m.daemon_trash_folder_in_use({ path }));
        }
        const git = await read<FolderGit>(`${ROUTES.projectGit(project.id)}?folderId=${encodeURIComponent(id)}`);
        if (git.isRepository && git.worktrees.some(worktree => pathKey(worktree.path) !== pathKey(path))) {
            throw new Error(m.daemon_trash_linked_worktrees({ path }));
        }
        return identity(path);
    };

    let preview: FolderRemovalPreview;
    let candidates = removed;
    if (command.type === 'project.delete') {
        // A desktop can be running alongside an older local daemon. Its normal deletion still works.
        const { folderIds } = await read<{ folderIds: string[] }>(ROUTES.folderTrash(project.id)).catch(() => ({
            folderIds: [] as string[],
        }));
        const checked = await Promise.all(
            removed
                .filter(folder => folderIds.includes(folder.id))
                .map(async folder => {
                    try {
                        await checkTarget(folder);
                        return folder;
                    } catch {
                        return undefined;
                    }
                })
        );
        candidates = checked.filter(folder => folder !== undefined);
        const eligibleIds = new Set(candidates.map(folder => folder.id));
        preview = {
            type: 'delete',
            name: project.name,
            paths: candidates.map(folder => folder.path),
            kept: removed.filter(folder => !eligibleIds.has(folder.id)).map(folder => folder.path),
        };
    } else {
        const first = replacement[0];
        const nextMain =
            first && ('path' in first ? first.path : project.folders.find(folder => folder.id === first.id)?.path);
        if (!nextMain) throw new Error(m.desktop_settings_trash_verify_failed());
        preview = {
            type: 'edit',
            paths: removed.map(folder => folder.path),
            nextMain,
            currentMain: project.folders[0]!.path,
            name: removed.length === 1 ? folderNames(project.folders)[project.folders.indexOf(removed[0]!)] : undefined,
        };
    }

    const initial = await Promise.all(candidates.map(folder => identity(folder.path).catch(() => undefined)));
    const choice = await confirm(preview);
    if (choice === 'cancel') return { canceled: true };
    if (choice === 'detach' || !candidates.length) {
        const response = await send(ROUTES.commands, command);
        const result = (await response.json()) as CommandResult;
        return { result, notTrashed: [] };
    }

    const targets = await Promise.all(
        candidates.map(async (folder, index) => {
            const saved = initial[index];
            const current = await checkTarget(folder);
            if (saved?.dev !== current.dev || saved.ino !== current.ino) {
                throw new Error(m.desktop_settings_trash_folder_changed({ path: folder.path }));
            }
            return { path: folder.path, ...saved };
        })
    );
    const body =
        command.type === 'project.delete' ? { command, folderIds: candidates.map(folder => folder.id) } : command;

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 20_000);
    let reserved: Awaited<ReturnType<typeof readReservedEdit>>;
    try {
        const response = await send(ROUTES.folderTrash(project.id), body, abort.signal);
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
            for (const { path, dev, ino } of targets) {
                try {
                    const { projects } = await read<RootSnapshot>(ROUTES.snapshot);
                    if (inUse(path, projects)) throw new Error('The folder is still in use');
                    const latest = await identity(path);
                    if (!isActive() || latest.dev !== dev || latest.ino !== ino)
                        throw new Error('The folder has changed');
                    await moveToTrash(resolve(path));
                } catch {
                    notTrashed.push(path);
                }
            }
        }
    } finally {
        abort.abort();
        await release();
    }
    return { result, notTrashed };
}
