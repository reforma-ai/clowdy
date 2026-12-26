import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';

import type {
    FolderSettings,
    FolderSetupState,
    Project,
    ProjectFolder,
    ProjectInfo,
    WorkspaceSetup,
} from '@clowdy/protocol';

export interface RemoteLink {
    /** The address as a person reads it, without the credentials it may carry. */
    text: string;
    /** Where a click goes: only for a repository on a web host, reached over https. */
    href?: string;
}

/** `host/owner/repo` on the web, for a host that has a dot in its name (a bare host name is more likely to be a machine than a site). */
function webAddress(host: string, path: string): RemoteLink | undefined {
    const repository = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');

    if (!host.includes('.') || !repository || /\s/.test(repository)) return undefined;

    return { text: `${host}/${repository}`, href: `https://${host}/${repository}` };
}

const SITES: Record<string, string> = {
    'github.com': 'GitHub',
    'gitlab.com': 'GitLab',
    'bitbucket.org': 'Bitbucket',
    'codeberg.org': 'Codeberg',
};

/** The site a repository link opens, for its button: `GitHub` for github.com, the host itself for a site Clowdy has no name for. */
export function siteName(href: string): string {
    const { host } = new URL(href);

    return SITES[host] ?? host;
}

/**
 * A git remote as a person reads it, with a link when it names a repository on a web host: `git@github.com:acme/app.git`, `ssh://git@host/acme/app.git`
 * and `https://host/acme/app.git` all become `https://host/acme/app`. Credentials in the address (`https://user:token@host/…`) are never shown or linked.
 * An address of another kind (a path, `file://`, plain `http`) is shown as it is, without a link.
 */
export function remoteLink(remote: string | undefined): RemoteLink | undefined {
    const raw = remote?.trim();

    if (!raw) return undefined;

    if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
        try {
            const url = new URL(raw);

            if (url.protocol === 'https:')
                return webAddress(url.host, url.pathname) ?? { text: `${url.host}${url.pathname}` };

            if (url.protocol === 'ssh:' || url.protocol === 'git:')
                return webAddress(url.hostname, url.pathname) ?? { text: `${url.hostname}${url.pathname}` };

            return { text: `${url.protocol}//${url.host}${url.pathname}` };
        } catch {
            // An address that does not parse (a bad port, a space in the host) is shown as written, less the part before an `@` that may be a password.
            return { text: raw.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/]*@/i, '$1') };
        }
    }

    // `[user@]host:path`, but not a Windows drive (`C:\repo`).
    const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)([^\\].*)$/.exec(raw);

    if (scp) return webAddress(scp[1], scp[2]) ?? { text: `${scp[1]}:${scp[2]}` };

    return { text: raw };
}

/** One folder as the project's page shows it. */
export interface FolderView {
    folder: ProjectFolder;
    /** Its short name among the project's folders (`folderNames`). */
    name: string;
    /** The first folder, where the agents work. */
    isMain: boolean;
    /** The daemon found it gone. False until the folders have been read. */
    missing: boolean;
    /** What a folder of a Space still needs on this device. One with a repository to clone is never `missing`: the clone makes the folder. */
    setup?: FolderSetupState;
    /** How many chats work in it by choice: they go back to the main folder when it leaves the project. Zero until the folders have been read. */
    chats: number;
    remote?: RemoteLink;
    /** Original spelling for repository identity checks. Use `remote` for display. */
    remoteUrl?: string;
}

/** The folder is gone from the disk and nothing in the app brings it back: one with a repository to clone is only waiting for that. */
export const isFolderMissing = (read: ProjectInfo['folders'][number] | undefined): boolean =>
    read?.exists === false && !read.setup?.cloneUrl;

/** The folders of a project in its order, each with what the daemon read about it (`ProjectInfo.folders`, matched by id). */
export function folderViews(
    project: Pick<Project, 'folders'>,
    info: Pick<ProjectInfo, 'folders'> | undefined
): FolderView[] {
    const names = folderNames(project.folders);

    return project.folders.map((folder, index) => {
        const read = info?.folders.find(entry => entry.folderId === folder.id);
        const remote = remoteLink(read?.remoteUrl);

        return {
            folder,
            name: names[index] ?? folder.path,
            isMain: index === 0,
            missing: isFolderMissing(read),
            ...(read?.setup && { setup: read.setup }),
            chats: read?.chats ?? 0,
            ...(remote && { remote }),
            ...(read?.remoteUrl && { remoteUrl: read.remoteUrl }),
        };
    });
}

/** Why a missing folder matters: without the main one the agents cannot work; another is left out of what they get. */
export function missingFolderNote(_project: Pick<Project, 'personal'>, isMain: boolean): string {
    return isMain ? m.desktop_settings_project_missing_main() : m.desktop_settings_project_missing_folder();
}

/** What using a different main folder means for chats. */
export function newMainMessage(projectName: string, next: string): string {
    return m.desktop_settings_project_main_changed({ projectName, next });
}

/** What a project holds, as the marks of its row. A count of none is left out. */
export function holdingMarks(info: Pick<ProjectInfo, 'chats' | 'tasks'> | undefined): string[] {
    if (!info) return [];

    return [
        ...(info.chats > 0 ? [m.desktop_settings_project_chat_count({ count: info.chats })] : []),
        ...(info.tasks > 0 ? [m.desktop_settings_project_task_count({ count: info.tasks })] : []),
    ];
}

/** What a project holds, for the line under the title of its page. */
export function holdingsLine(info: Pick<ProjectInfo, 'chats' | 'tasks'> | undefined): string | undefined {
    if (!info) return undefined;
    if (info.chats === 0 && info.tasks === 0) return m.desktop_settings_project_no_items();

    return m.desktop_settings_project_holdings({
        chats: m.desktop_settings_project_chat_count({ count: info.chats }),
        tasks: m.desktop_settings_project_task_count({ count: info.tasks }),
    });
}

/** The line under the title of a project's page: what the personal space is, or what any other project holds. */
export function projectNote(
    project: Pick<Project, 'personal'>,
    info: Pick<ProjectInfo, 'chats' | 'tasks'> | undefined
): string | undefined {
    return project.personal ? m.desktop_settings_project_personal_note() : holdingsLine(info);
}

/** What removing a project deletes from Clowdy. */
function removalImpact(name: string, info: Pick<ProjectInfo, 'chats' | 'tasks'> | undefined): string {
    return info && (info.chats > 0 || info.tasks > 0)
        ? m.desktop_settings_project_remove_counts({
              name,
              chats: m.desktop_settings_project_chat_count({ count: info.chats }),
              tasks: m.desktop_settings_project_task_count({ count: info.tasks }),
          })
        : m.desktop_settings_project_remove({ name });
}

/** What removing a project deletes, and that its folders stay, for its confirmation. */
export function removalMessage(
    name: string,
    paths: readonly string[],
    info: Pick<ProjectInfo, 'chats' | 'tasks'> | undefined
): string {
    const stays =
        paths.length === 1
            ? m.desktop_settings_project_keeps_folder({ path: paths[0]! })
            : m.desktop_settings_project_keeps_folders({ count: paths.length });

    return `${removalImpact(name, info)} ${stays}`;
}

/** What the Workspace dialog of a folder edits, as the text of its three fields. */
export interface WorkspaceFields {
    baseBranch: string;
    /** One path per line. */
    files: string;
    command: string;
}

/** What saving the fields sends: `null` clears a field, so the folder follows its repository's default branch and has no setup again. */
export interface WorkspacePatch {
    baseBranch: string | null;
    setup: WorkspaceSetup | null;
}

/** The fields' text for a folder's settings. */
export function workspaceFields(settings: FolderSettings | undefined): WorkspaceFields {
    return {
        baseBranch: settings?.baseBranch ?? '',
        files: (settings?.setup?.files ?? []).join('\n'),
        command: settings?.setup?.command ?? '',
    };
}

/**
 * The lines of a files field: each trimmed, a `\` written as `/` (the daemon takes `/` on every system, so a path typed the Windows way is the same file) and a leading
 * `./` left off (`./.env` is `.env`), the empty lines left out.
 */
export const workspaceFileLines = (text: string): string[] =>
    text
        .split(/\r?\n/)
        .map(line =>
            line
                .trim()
                .replace(/\\/g, '/')
                .replace(/^(\.\/)+/, '')
        )
        .filter(Boolean);

/** What saving the fields sends. A field with nothing in it clears, and a setup with no files and no command is none. */
export function workspacePatch(fields: WorkspaceFields): WorkspacePatch {
    const files = workspaceFileLines(fields.files);
    const command = fields.command.trim();

    return {
        baseBranch: fields.baseBranch.trim() || null,
        setup: files.length > 0 || command ? { files, ...(command && { command }) } : null,
    };
}

/** Whether saving `fields` would leave the folder's `settings` as they are. */
export const isWorkspaceSaved = (fields: WorkspaceFields, settings: FolderSettings | undefined): boolean =>
    JSON.stringify(workspacePatch(fields)) === JSON.stringify(workspacePatch(workspaceFields(settings)));
