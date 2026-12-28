import { FileIcon } from '@clowdy/components/FileIcon';
import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';

import { LinkIcon } from './LinkIcon';
import {
    isFolderReference,
    isUrlReference,
    linkView,
    referenceDirectory,
    referenceName,
    relativeOf,
} from './taskReferences';

import type { ProjectFolder, TaskReference } from '@clowdy/protocol';
import type { ReactNode } from 'react';

export interface ReferenceView {
    name: string;
    icon: ReactNode;
    /** Where it is, when the name does not say it. */
    description?: string;
    /** The whole path or address, or why the output does not open. */
    hint: string;
    /** Whether a press may open it: not a file of a folder that has left the space, nor an unsafe address. */
    opens: boolean;
}

/** What a row says of a file, folder or link that a task or a chat holds. `titleOf` gives the title a pull request has on its site (`usePullRequestTitles`). A space with several folders says which folder a path is in. */
export function referenceView(
    reference: TaskReference,
    folders: readonly ProjectFolder[],
    titleOf?: (url: string) => string | undefined
): ReferenceView {
    if (isUrlReference(reference)) {
        const { href, isPullRequest, name, description } = linkView(reference, titleOf?.(reference.url));

        return {
            name,
            description,
            icon: <LinkIcon href={href} isPullRequest={isPullRequest} />,
            hint: href ?? m.desktop_output_link_unavailable(),
            opens: href !== undefined,
        };
    }

    const index = folders.findIndex(folder => folder.id === reference.folderId);
    // A space with one folder has nothing to tell apart; with several, the path starts with the folder's name.
    const place = folders.length > 1 && index !== -1 ? `${folderNames(folders)[index]}/` : '';
    const relative = relativeOf(reference);

    return {
        name: referenceName(reference),
        description: `${place}${referenceDirectory(reference)}`,
        icon: <FileIcon path={relative} kind={isFolderReference(reference) ? 'directory' : 'file'} />,
        hint: index === -1 ? m.desktop_reference_folder_gone() : `${place}${relative}`,
        opens: index !== -1,
    };
}
