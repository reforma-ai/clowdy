import { FileIcon } from '@clowdy/components/FileIcon';
import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';

import { ChatIcon } from '../agents/ChatIcon';
import { StatusIcon } from '../tasks/status';

import type { RichInputTriggerItem } from '@clowdy/components/RichInput';
import type {
    Chat,
    FolderId,
    ProjectFileMatch,
    ProjectFolder,
    Run,
    SkillEntry,
    Task,
    TaskStatus,
} from '@clowdy/protocol';

/** How many of each kind the `@` menu lists: it is a pick list, not a search page. */
export const TASKS_SHOWN = 6;
export const CHATS_SHOWN = 6;
export const FILES_SHOWN = 20;

const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
const hasAll = (words: string[], text: string) => words.every(word => text.includes(word));

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** Tasks whose key or title has every word typed, the newest first. */
export function taskItems(
    tasks: readonly Task[],
    query: string,
    statuses: readonly TaskStatus[] = []
): RichInputTriggerItem[] {
    const words = wordsOf(query);

    return tasks
        .filter(task => hasAll(words, `${task.key} ${task.title}`.toLowerCase()))
        .toSorted((a, b) => b.number - a.number)
        .slice(0, TASKS_SHOWN)
        .map(task => {
            const data = { key: task.key, title: task.title };
            const status = statuses.find(status => status.id === task.statusId);

            return {
                value: `task:${task.key}`,
                label: task.key,
                description: task.title,
                icon: status && <StatusIcon category={status.category} />,
                section: 'Tasks',
                kind: 'task',
                displayText: task.key,
                data,
            };
        });
}

/** Other chats of this project, most recently active first. Archived chats are searchable by title too. */
export function chatItems(
    chats: readonly Chat[],
    query: string,
    currentChatId?: string,
    runs?: { get(id: string): Run | undefined }
): RichInputTriggerItem[] {
    const words = wordsOf(query);

    return chats
        .filter(chat => chat.id !== currentChatId && hasAll(words, `${chat.title} ${chat.id}`.toLowerCase()))
        .toSorted(
            (a, b) =>
                Number(a.archivedAt !== undefined) - Number(b.archivedAt !== undefined) || b.updatedAt - a.updatedAt
        )
        .slice(0, CHATS_SHOWN)
        .map(chat => {
            const data = { chatId: chat.id, title: chat.title };

            return {
                value: `chat:${chat.id}`,
                label: chat.title,
                description: chat.archivedAt !== undefined ? 'Archived' : undefined,
                icon: (
                    <ChatIcon
                        chat={chat}
                        run={chat.orchestratorRunId ? runs?.get(chat.orchestratorRunId) : undefined}
                        showStatus={false}
                    />
                ),
                section: m.desktop_conversation_chats(),
                kind: 'chat',
                displayText: chat.title,
                data,
            };
        });
}

/** `relative` (with `/`) below an absolute folder, with the folder's own separator, so a Windows path stays one. */
function underFolder(folder: string, relative: string): string {
    const windows = folder.includes('\\') && !folder.includes('/');
    const separator = windows ? '\\' : '/';

    return `${folder.replace(/[\\/]+$/, '')}${separator}${windows ? relative.replaceAll('/', '\\') : relative}`;
}

/**
 * The path an agent reads a file by: relative to the folder it works in (`home`, the main folder when none is named: its cwd, which for a chat in a worktree is the worktree,
 * and the list the file came from is the worktree's), and the absolute path of the folder's own checkout for a file of another folder, which is not under its cwd.
 */
const agentPathOf = (
    folders: readonly ProjectFolder[],
    folder: ProjectFolder,
    home: FolderId | undefined,
    path: string
) => ((home ?? folders[0]?.id) === folder.id ? path : underFolder(folder.path, path));

/**
 * The files the daemon found, as it ranked them. A file of the folder the chat works in (`home`, the main folder for none) reaches the agent by its path from there, its
 * working directory (the worktree, when the chat has one and the list is the worktree's); another folder's by its absolute path. With several folders the suggestion names
 * the folder (`<folder name>/<path>`).
 */
export function fileItems(
    matches: readonly ProjectFileMatch[],
    folders: readonly ProjectFolder[],
    home?: FolderId
): RichInputTriggerItem[] {
    const names = folderNames(folders);
    const several = folders.length > 1;

    return matches.flatMap(({ folderId, path }) => {
        const index = folders.findIndex(folder => folder.id === folderId);
        const folder = folders[index];

        // A folder the project no longer has: the answer was for its list before the change.
        if (!folder) return [];

        const shown = several ? `${names[index]}/${path}` : path;
        const data = { path: agentPathOf(folders, folder, home, path) };

        return {
            value: `file:${folderId}:${path}`,
            label: baseName(path),
            description: folderOf(shown) || undefined,
            icon: <FileIcon path={path} kind="file" />,
            section: 'Files',
            kind: 'file',
            displayText: baseName(path),
            data,
        };
    });
}

/** A skill as an agent knows it: the catalog's `user:deploy` is the plugin name Clowdy gave a user skill, the folder is `deploy`. */
export const skillName = (entry: Pick<SkillEntry, 'name'>) => entry.name.replace(/^user:/, '');

/**
 * The skills a person may ask for: the user's and the project's that are on. The system ones belong to the orchestrator
 * and it starts from them by itself. A name both a user and a project skill have is listed once.
 */
export function skillItems(entries: readonly SkillEntry[], query: string): RichInputTriggerItem[] {
    const words = wordsOf(query);
    const seen = new Set<string>();
    const items: RichInputTriggerItem[] = [];

    for (const entry of entries) {
        const name = skillName(entry);

        if (
            entry.source === 'system' ||
            !entry.enabled ||
            seen.has(name) ||
            !hasAll(words, `${name} ${entry.description}`.toLowerCase())
        )
            continue;

        seen.add(name);
        items.push({
            value: `skill:${name}`,
            label: `/${name}`,
            description: entry.description,
            kind: 'command',
            displayText: `/${name}`,
            data: { name },
        });
    }

    return items;
}
