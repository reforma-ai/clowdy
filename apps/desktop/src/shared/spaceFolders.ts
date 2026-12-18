import type { Command, CommandResult, Project } from '@clowdy/protocol';

type ProjectUpdate = Extract<Command, { type: 'project.update' }>;

export type SpaceFolderEdit = Required<Pick<ProjectUpdate, 'projectId' | 'folders' | 'expectedFolders'>>;

export interface AppliedSpaceFolderEdit {
    result: CommandResult<{ project: Project }>;
    /** Absolute paths that could not be moved after the space edit succeeded. */
    notTrashed: string[];
}

export type SpaceFolderTrashResult = AppliedSpaceFolderEdit | { canceled: true };
