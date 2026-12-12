import { toast } from '@clowdy/components/Toast';
import { FileSystemError } from '@clowdy/file-manager/provider';
import { SERVER_FILES } from '@clowdy/protocol';

import { openInFiles } from '../files/openInFiles';
import { isPlaceReady } from '../sidePanel/currentPlace';
import { SERVERS_REMOTE_NOTE, serversAreRemote } from './serversStore';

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
 * Nothing happens on a remote host, where the explanation stands in the place of the button. `failure` titles the toast of a file that cannot be read, written or opened: the
 * settings button of a list that has servers reuses this to open the file for editing.
 */
export async function addServer(
    { root, projectId, place, transport: bound }: ServerContext,
    failure = 'Couldn’t add a command or link'
): Promise<AddServerResult> {
    const transport = bound ?? root.transportFor?.({ projectId, workspaceId: place.workspace?.id }) ?? root.transport;
    if (serversAreRemote(transport)) return refused(SERVERS_REMOTE_NOTE);

    if (!isPlaceReady(place)) return refused('The worktree is not made yet');

    const files = transport.fileSystem(projectId, place.folder.id, place.workspace?.id);
    let file: string | undefined;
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
        }

        if (file === undefined) {
            file = at = SERVER_FILES[0];

            try {
                await files.write(file, LAUNCH_FILE_TEMPLATE, { expectedVersion: null });
                created = true;
            } catch (error) {
                // Another window made it a moment ago: it is the file to open.
                if (!FileSystemError.is(error, 'Exists')) throw error;
            }
        }
    } catch {
        toast.error({ title: failure, message: `Couldn’t read or write ${at}` });

        return refused('Couldn’t read or write the launch file');
    }

    if (!(await openInFiles(root, projectId, place, file))) {
        toast.error({ title: failure, message: `Couldn’t open ${file}` });

        return refused(`Couldn’t open ${file}`);
    }

    return { ok: true, file, created };
}
