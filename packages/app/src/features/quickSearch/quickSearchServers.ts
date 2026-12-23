import { serverPress } from '../servers/ServerRow';
import {
    openServer,
    type ServerContext,
    showServerOutput,
    startServer,
    stopServer,
    whyNotOpen,
} from '../servers/serverActions';
import { SERVER_CAPTIONS, serverAddress, serverCaption, serverNote } from '../servers/serverRows';

import type { ProjectId, ServerInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';
import type { ServerRow } from '../servers/serversStore';
import type { Place } from '../sidePanel/currentPlace';
import type { FoundCommand } from './QuickSearchModel';

export interface FoundCommandsInput {
    rows: readonly ServerRow[];
    query: string;
    root: RootStore;
    projectId: ProjectId;
    place: Place;
    transport: Transport;
}

function commandNote(row: ServerRow): string | undefined {
    const { server, pending } = row;

    if (server.kind === 'link') return serverAddress(server);

    if (pending !== undefined || server.status === 'starting') return serverCaption(row);

    return (
        serverNote(row) ?? serverAddress(server) ?? (server.status === 'running' ? SERVER_CAPTIONS.running : undefined)
    );
}

function scoreCommand(server: ServerInfo, words: readonly string[]): number {
    const first = words[0];

    if (first === undefined) return 0;

    const name = server.name.toLowerCase();

    if (words.every(word => name.includes(word))) return name.startsWith(first) ? 0 : 1;

    const address = serverAddress(server)?.toLowerCase();

    if (address && words.every(word => name.includes(word) || address.includes(word))) return 2;

    return -1;
}

/**
 * The valid commands, servers, and links of a place that match `query`, keeping launch-file order on ties.
 * With nothing typed, all valid entries are returned in launch-file order.
 */
export function foundCommands({ rows, query, root, projectId, place, transport }: FoundCommandsInput): FoundCommand[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const context: ServerContext = { root, projectId, place, transport };
    const matched: Array<{ score: number; item: FoundCommand }> = [];

    for (const row of rows) {
        if (row.server.status === 'invalid') continue;

        const score = scoreCommand(row.server, words);

        if (score < 0) continue;

        const canOpen =
            row.pending === undefined &&
            row.canOpen &&
            whyNotOpen(projectId, row.server, root.browserSettings?.enabled ?? false, transport) === undefined;
        const press = serverPress(row, canOpen);
        const primaryAction = press ?? (row.canShowOutput ? 'output' : undefined);

        matched.push({
            score,
            item: {
                kind: 'command',
                id: `command:${row.key}`,
                row,
                primaryAction,
                note: commandNote(row),
                open: () => void openServer(root, projectId, row.server, 'new-tab', transport),
                start: () => void startServer(context, row.server),
                stop: () => void stopServer(context, row.server),
                showOutput: () => void showServerOutput(context, row.server),
            },
        });
    }

    if (words.length > 0) matched.sort((a, b) => a.score - b.score);

    return matched.map(({ item }) => item);
}
