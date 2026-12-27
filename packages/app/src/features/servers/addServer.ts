import { toast } from '@clowdy/components/Toast';
import { FileSystemError } from '@clowdy/file-manager/provider';
import * as m from '@clowdy/i18n/messages';
import { SERVER_FILES } from '@clowdy/protocol';

import { openInFiles } from '../files/openInFiles';
import { isPlaceReady } from '../sidePanel/currentPlace';
import { EMPTY_LAUNCH_FILE, readLaunchFile } from './launchFile';

import type { ServerContext } from './serverActions';

/**
 * What the file Add server makes holds: one example entry for the person to edit. It is text and not `JSON.stringify` of an object so that the arguments stay on one line, as a person
 * writes them; the file is JSON with comments, so the person may add their own.
 */
export const LAUNCH_FILE_TEMPLATE = `{
    "version": "0.0.1",
    "configurations": [
        {
            "name": "dev",
            "runtimeExecutable": "npm",
            "runtimeArgs": ["run", "dev"],
            "port": 3000
        }
    ]
}
`;

/** The title of the toast when an Edit or Configure button cannot open the launch file of a list that has entries. */
export const EDIT_LAUNCH_FILE_FAILURE = 'Couldn’t open the launch file';

/** How Add server ended: the file that is open in the Files tab now, and whether this call made it. */
export type AddServerResult = { ok: true; file: string; created: boolean } | { ok: false; message: string };

const refused = (message: string): AddServerResult => ({ ok: false, message });

/**
 * Opens a launch file of the place in the Files tab, to be edited: the first of `.clowdy/launch.json` and `.claude/launch.json` that exists there. With neither it makes
 * `.clowdy/launch.json` (and its folder) with one example entry, and opens that. No program writes into a file that is there: the file is made only where the file system says nothing
 * is, and refuses to replace one that appeared since (`expectedVersion: null`), in which case that one is opened. A file that cannot be read is not guessed to be missing.
 * Manual editing starts with an empty file or an inherited launch file, without adding an example.
 * `failure` titles the toast of a file that cannot be read, written or opened.
 */
export async function addServer(
    { root, projectId, place, transport: bound }: ServerContext,
    failure = 'Couldn’t add a command or link',
    mode?: 'edit'
): Promise<AddServerResult> {
    const transport = bound ?? root.transportFor({ projectId, workspaceId: place.workspace?.id });

    if (!isPlaceReady(place)) return refused('The worktree is not made yet');

    const files = transport.fileSystem(projectId, place.folder.id, place.workspace?.id);
    const checkout = mode === 'edit' && place.workspace ? transport.fileSystem(projectId, place.folder.id) : undefined;
    let file: string | undefined;
    let inheritedText: string | undefined;
    // The file that was being read or written when something failed.
    let at: string = SERVER_FILES[0];
    let created = false;

    try {
        for (const candidate of SERVER_FILES) {
            at = candidate;

            try {
                await files.read(candidate);
                file = candidate;

                break;
            } catch (error) {
                if (!FileSystemError.is(error, 'NotFound')) throw error;
            }

            const inherited = checkout && (await readLaunchFile(checkout, candidate));
            if (inherited) {
                inheritedText = inherited.text;
                break;
            }
        }

        if (file === undefined) {
            file = at = inheritedText === undefined ? SERVER_FILES[0] : at;
            const initial = inheritedText ?? (mode === 'edit' ? EMPTY_LAUNCH_FILE : LAUNCH_FILE_TEMPLATE);

            try {
                await files.write(file, initial, { expectedVersion: null });
                created = true;
            } catch (error) {
                // Another window made it a moment ago: it is the file to open.
                if (!FileSystemError.is(error, 'Exists')) throw error;
            }
        }
    } catch {
        toast.error({ title: failure, message: m.desktop_read_write_failed_path({ path: at }) });

        return refused('Couldn’t read or write the launch file');
    }

    if (!(await openInFiles(root, projectId, place, file, { transport: bound }))) {
        toast.error({ title: failure, message: m.desktop_open_failed_path({ path: file }) });

        return refused(m.desktop_open_failed_path({ path: file }));
    }

    return { ok: true, file, created };
}
