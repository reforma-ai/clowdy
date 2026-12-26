import type { FolderSetupRow } from '../../spaceFolders/SpaceFolderSetup';
import type { FolderView } from './projectView';

/** Puts what the Space says of a folder beside the folder of the project it is on this device. The daemon already matched them (`placeSpaceFolders`), so the path tells. */
export function mergeSpaceFolderRows(
    views: readonly FolderView[],
    rows: readonly FolderSetupRow[]
): { view?: FolderView; setup?: FolderSetupRow }[] {
    const byPath = new Map(rows.flatMap(row => (row.path ? [[row.path, row] as const] : [])));
    const paired = views.map(view => ({ view, setup: byPath.get(view.folder.path) }));
    const used = new Set(paired.map(({ setup }) => setup));

    return [...paired, ...rows.filter(row => !used.has(row)).map(setup => ({ setup }))];
}
