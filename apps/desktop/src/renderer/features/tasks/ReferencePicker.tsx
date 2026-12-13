import * as m from '@clowdy/i18n/messages';
import { useEffect, useMemo, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { quickSearchSource } from '../quickSearch/quickSearchSource';
import { currentPlace, isPlaceReady } from '../sidePanel/currentPlace';
import { referenceOptions } from './referenceOptions';
import { referenceOf } from './taskReferences';

import type { TaskReference } from '@clowdy/protocol';

/** How long the typing rests before the files are searched: the search is the palette's, a call to the daemon, and not one to make for every key. */
const SEARCH_DELAY_MS = 150;

export interface ReferencePickerProps {
    /** The element the picker opens beside. */
    anchor: Element;
    /** What the task points at already: those rows are off. */
    taken: readonly TaskReference[];
    /** A file or folder was chosen: the reference to add. */
    onPick: (reference: TaskReference) => void;
    onClose: () => void;
}

interface Found {
    /** The words the paths answer. */
    query: string;
    paths: string[];
    isFailed: boolean;
}

/**
 * The files of the place the window works in that answer the words typed, found by the palette's search of files (the daemon's list of the project's files and the tree's own,
 * `quickSearchSource`). Nothing is searched for no words. The paths stay while the next words are looked for, so the list does not flash empty between two keys.
 */
function useFoundFiles(query: string) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const place = currentPlace(project, ui);
    // The parts of the place, not the place, which is made again on every draw.
    const { folder, workspace } = place;
    const [found, setFound] = useState<Found>({ query: '', paths: [], isFailed: false });
    const words = query.trim();

    useEffect(() => {
        if (!words) return;

        let isCurrent = true;
        const timer = setTimeout(() => {
            const settle = (next: Omit<Found, 'query'>) => isCurrent && setFound({ query: words, ...next });

            quickSearchSource(root, project, { folder, workspace })
                .files(words)
                .then(
                    paths => settle({ paths, isFailed: false }),
                    () => settle({ paths: [], isFailed: true })
                );
        }, SEARCH_DELAY_MS);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [root, project, folder, workspace, words]);

    return { place, found, isSearching: words !== '' && found.query !== words };
}

/**
 * The picker of a reference: a field to find a file or folder of the place the window works in (the folder's own checkout, or the open chat's worktree), and a short list of what
 * it found. A pick is the path inside the folder, which is the same in a worktree: a reference follows the folder.
 */
export function ReferencePicker({ anchor, taken, onPick, onClose }: ReferencePickerProps) {
    const [query, setQuery] = useState('');
    const { place, found, isSearching } = useFoundFiles(query);
    const options = useMemo(
        () => (query.trim() === '' ? [] : referenceOptions(found.paths, query, place.folder.id, taken)),
        [found.paths, query, place.folder.id, taken]
    );

    let empty = m.desktop_reference_no_matches();

    if (!isPlaceReady(place)) empty = m.desktop_workspace_the_worktree_is_not_made_yet();
    else if (query.trim() === '') empty = m.desktop_reference_type_name();
    else if (isSearching) empty = m.desktop_reference_searching();
    else if (found.isFailed) empty = m.desktop_reference_search_failed();

    return (
        <PickerPopover
            anchor={anchor}
            options={options}
            aria-label={m.desktop_workspace_add_file_or_folder()}
            placeholder={m.desktop_workspace_find_a_file_or_folder()}
            empty={empty}
            onQueryChange={setQuery}
            onPick={path => onPick(referenceOf(place.folder.id, path, path.endsWith('/')))}
            onClose={onClose}
        />
    );
}
