import type { Command, CommandResult } from '@clowdy/protocol';

type ProjectUpdate = Extract<Command, { type: 'project.update' }>;

export type SpaceFolderEdit = Required<Pick<ProjectUpdate, 'projectId' | 'folders' | 'expectedFolders'>>;

/** A Space on this computer to delete, and where its account keeps it, for one that is deleted there too. */
export type SpaceDeletion = Required<
    Pick<Extract<Command, { type: 'project.delete' }>, 'projectId' | 'expectedFolders'>
> & { cloud?: { connectionId: string; spaceId: string } };

export interface AppliedSpaceFolderEdit {
    result: CommandResult;
    /** Absolute paths that could not be moved after the space edit succeeded. */
    notTrashed: string[];
}

/** A folder of the Space that is being deleted, as its confirmation lists it. */
export interface DeletedSpaceFolder {
    path: string;
    /** The linked worktrees that go to Trash with it. */
    worktrees: readonly string[];
    /** Whether it can go to Trash. Another Space may use it, or Clowdy could not check it. */
    canTrash: boolean;
    /** Nothing is at its path any more, so there is nothing to move or to keep. */
    isMissing?: boolean;
}

export interface SpaceDeletionChoice {
    /** Also delete the Space from this device. Always so for one that is nowhere else. */
    local: boolean;
    /** Also move its folders to Trash. */
    trash: boolean;
}

/** What came of confirming: done, or why not. `cloudDeleted` says the account has let go of the Space though this device has not. */
export type SpaceFolderRemovalReply = { ok: true } | { ok: false; error: unknown; cloudDeleted?: boolean };

export interface FolderRemovalDialog {
    type: 'edit';
    title: string;
    message?: string;
    folderPath: string;
    home?: string;
    /** The folder and its linked worktrees, when they can go to Trash. */
    paths: string[];
}

export interface SpaceDeletionDialog {
    type: 'delete';
    title: string;
    name: string;
    inCloud: boolean;
    /** Its agents are working, so this device cannot let go of it now. */
    isBusy: boolean;
    home?: string;
    folders: DeletedSpaceFolder[];
}

export type SpaceFolderRemovalDialog = FolderRemovalDialog | SpaceDeletionDialog;

export const SPACE_FOLDER_REMOVAL_DIALOG = {
    load: 'space-folder-removal:load',
    resize: 'space-folder-removal:resize',
    apply: 'space-folder-removal:apply',
    close: 'space-folder-removal:close',
} as const;

export type SpaceFolderRemovalResult = AppliedSpaceFolderEdit | { canceled: true };

export interface SpaceDeletionResult {
    cloudDeleted: boolean;
    localDeleted: boolean;
    /** Absolute paths that could not be moved to Trash. */
    notTrashed: string[];
}
