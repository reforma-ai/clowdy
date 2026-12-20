import { FileIcon } from '@clowdy/components/FileIcon';
import * as m from '@clowdy/i18n/messages';

import { referenceOf, sameReference } from './taskReferences';

import type { FolderId, TaskReference } from '@clowdy/protocol';
import type { PickerOption } from '../../shared/PickerPopover';

/** How many folders and files the list shows: the search answers with up to a hundred files, and a list of that length is not one to scan. */
const FOLDERS_SHOWN = 6;
const FILES_SHOWN = 40;

const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The folders the found files are in, which the search of files has no list of: those whose path has every word typed and whose own name has the last one (`tasks` finds
 * `features/tasks`, and `renderer tasks` finds it too, since `renderer` is above it), the ones whose name starts with the first word first, then the shorter paths.
 */
export function matchingFolders(paths: readonly string[], query: string): string[] {
    const words = wordsOf(query);
    const first = words[0] ?? '';
    const last = words.at(-1) ?? '';
    const folders = new Set<string>();

    for (const path of paths) {
        for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
            folders.add(path.slice(0, slash));
        }
    }

    const nameOf = (folder: string) => folder.slice(folder.lastIndexOf('/') + 1).toLowerCase();

    return [...folders]
        .filter(folder => words.every(word => folder.toLowerCase().includes(word)) && nameOf(folder).includes(last))
        .toSorted(
            (a, b) => Number(nameOf(b).startsWith(first)) - Number(nameOf(a).startsWith(first)) || a.length - b.length
        )
        .slice(0, FOLDERS_SHOWN);
}

/** What a row says: the name first, so a narrow list cuts the folders and not the name, and the folders after it, which is also what typing filters on. */
function labelOf(relative: string): string {
    const slash = relative.lastIndexOf('/');

    return slash === -1 ? relative : `${relative.slice(slash + 1)}  ${relative.slice(0, slash)}`;
}

/**
 * The rows of the picker for the files a search found: the folders above them, then the files. A file or folder the task points at already is there, off and marked, so
 * the person sees why it cannot be added again. The id of a row is the path a reference holds: a folder's ends with a slash.
 */
export function referenceOptions(
    paths: readonly string[],
    query: string,
    folderId: FolderId,
    taken: readonly TaskReference[]
): PickerOption[] {
    const folders = matchingFolders(paths, query);
    const isGrouped = folders.length > 0;
    const row = (relative: string, isFolder: boolean): PickerOption => {
        const reference = referenceOf(folderId, relative, isFolder);
        const isTaken = taken.some(candidate => sameReference(candidate, reference));

        return {
            id: reference.path,
            label: labelOf(relative),
            icon: <FileIcon path={relative} kind={isFolder ? 'directory' : 'file'} />,
            description: isTaken ? m.desktop_workspace_added() : undefined,
            isDisabled: isTaken,
            group: isGrouped ? (isFolder ? m.desktop_workspace_folders() : m.common_files()) : undefined,
        };
    };

    return [...folders.map(folder => row(folder, true)), ...paths.slice(0, FILES_SHOWN).map(path => row(path, false))];
}
