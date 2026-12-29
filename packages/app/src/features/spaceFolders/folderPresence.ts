import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { isFolderMissing } from '../settings/projects/projectView';

import type { Project, ProjectInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** Whether the device has files in any folder of its project. Folders that were not read yet count as there. */
export function hasFolderFiles(
    { project, transport }: { project: Project; transport: Transport },
    info: ProjectInfo | undefined = projectsInfoOf(transport).get(project.id)
): boolean {
    return project.folders.some(folder => {
        const read = info?.folders.find(({ folderId }) => folderId === folder.id);
        return (!read?.setup || read.setup.hasFiles === true) && !isFolderMissing(read);
    });
}
