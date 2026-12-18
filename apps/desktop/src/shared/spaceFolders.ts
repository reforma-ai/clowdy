import type { Command, CommandResult } from '@clowdy/protocol';

type ProjectUpdate = Extract<Command, { type: 'project.update' }>;

export type SpaceFolderEdit = Required<Pick<ProjectUpdate, 'projectId' | 'folders' | 'expectedFolders'>>;

export type SpaceDeletion = Required<
    Pick<Extract<Command, { type: 'project.delete' }>, 'projectId' | 'expectedFolders'>
>;

export interface AppliedSpaceFolderEdit {
    result: CommandResult;
    /** Absolute paths that could not be moved after the space edit succeeded. */
    notTrashed: string[];
}

export type SpaceFolderRemoval = ({ type: 'edit' } & SpaceFolderEdit) | ({ type: 'delete' } & SpaceDeletion);

export interface SpaceFolderRemovalDialog {
    title: string;
    message?: string;
    folderPath?: string;
    home?: string;
    deleting: boolean;
    paths: string[];
    kept: string[];
}

export const SPACE_FOLDER_REMOVAL_DIALOG = {
    load: 'space-folder-removal:load',
    resize: 'space-folder-removal:resize',
    apply: 'space-folder-removal:apply',
    close: 'space-folder-removal:close',
} as const;

export type SpaceFolderRemovalResult = AppliedSpaceFolderEdit | { canceled: true };
