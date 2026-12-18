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

export type SpaceFolderTrashResult = AppliedSpaceFolderEdit | { canceled: true };
