import { Button } from '@clowdy/components/Button';
import { GridList } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Settings } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useOptionalProjectState, useOptionalRootStore } from '../../stores/hooks';
import { openInFiles } from '../files/openInFiles';
import { CommandsEditTrigger } from '../servers/CommandsEditMenu';
import { ServerGridItem, type ServerHandlers } from '../servers/ServerRow';
import { whyNotOpenRemoteServer } from '../servers/serverActions';
import { serverType } from '../servers/serverRows';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { type ServersView, useServers } from '../servers/useServers';
import { currentPlace, type Place, placePath } from '../sidePanel/currentPlace';
import styles from './BrowserServers.module.css';

import type { ProjectId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { OpenMode } from '../servers/serverActions';
import type { ServerRow } from '../servers/serversStore';

/** The servers of the place the window works in (the open chat's folder or worktree), for a surface of the browser, and a way to open one of its launch files. Read it from inside an observer. */
export interface BrowserServersView extends ServersView {
    place: Place | undefined;
    /** Opens a launch file of the place in the Files tab, to read what is wrong with it. */
    openFile: (file: string) => Promise<void>;
    /** Where the place is on the disk, for the card of a row that says where its server runs. */
    folder: string;
}

type ServerTarget = { projectId: ProjectId; place: Place };

function useBrowserServers(target?: ServerTarget): BrowserServersView {
    const root = useOptionalRootStore();
    const transport = usePlaceTransport();
    const project = useOptionalProjectState();
    const ui = project ? root?.projectUi(project.id) : root?.selectedProjectUi;
    const place = target?.place ?? (project && ui ? currentPlace(project, ui) : undefined);
    const projectId = target?.projectId ?? project?.id;
    const view = useServers(projectId, place);
    const openFile = async (file: string) => {
        if (!root || !projectId || !place) return;
        if (!(await openInFiles(root, projectId, place, file, target && { transport })))
            toast.error({ message: m.desktop_connections_couldn_t_open_v0({ v0: file }) });
    };

    return { ...view, place, openFile, folder: place ? placePath(place) : '' };
}

/** A refusal of a start that the row would not show by itself: the server is where it was, and a toast alone is gone in a moment. */
interface Refusal {
    name: string;
    message: string;
}

/** A launch file's problem as a row's description: a phrase that explains what is wrong is read whole, so it wraps in place of being cut short. */
export function wrapped(note: string): ReactNode {
    return <span className={styles.wrapped}>{note}</span>;
}

/** The line that says what the tab is for, at the left edge of the column, with its own control at the right edge when it has one. */
function Hint({ children, action }: { children: ReactNode; action?: ReactNode }) {
    return (
        <div className={styles.hint}>
            <Text variant="sm" color="secondary" className={styles.hintText}>
                {children}
            </Text>
            {action}
        </div>
    );
}

/**
 * What an empty browser tab shows in place of the blank page: a hint on what the tab is for, and under it the servers and links of the place the window works in, each with the control for its
 * state, in the middle of the page as one group. A command with no address is left out: Play on it shows a terminal, not a page, and Info and the Terminal tab are where it is run. A card drawn over the page (`data-browser-page-overlay` hides the native view under it, as the welcome does), so it is mounted only while the tab is empty. Playing a server waits until it answers
 * and then loads it in this tab (`mode` `navigate`), or in a new one when no tab is there to take it, as on the new tab page of a draft (`browser-new-tab`).
 * With no tab at all there is no native view to hide (`coversPage` false): the page area then counts as on show, so an agent that asks for the browser gets its tab
 * opened here instead of waiting for a page that only its own tab would bring.
 */
export function BrowserServersCard({
    mode = 'navigate',
    coversPage = true,
    preview,
}: {
    mode?: OpenMode;
    coversPage?: boolean;
    preview?: ServerTarget & { open: (url: string) => void };
}) {
    const { explanation, servers, actions, place, openFile, folder } = useBrowserServers(preview);
    const rowActions = preview
        ? { ...actions, whyNotOpen: (server: ServerRow['server']) => whyNotOpenRemoteServer(server, 'device') }
        : actions;
    const [refusal, setRefusal] = useState<Refusal>();
    const mounted = useRef(true);
    const refused =
        refusal && servers?.rows.find(row => row.server.name === refusal.name && row.server.status !== 'invalid');

    // The refusal belongs to the server as it was when it was refused: once it has been anything but stopped, started elsewhere or not, the note is old news.
    if (refusal && refused && refused.server.status !== 'stopped') setRefusal(undefined);

    useEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
        };
    }, []);

    const open = (row: ServerRow) => {
        if (!preview) return actions.open(row.server, mode);
        if (row.canOpen && row.server.url && rowActions.whyNotOpen(row.server) === undefined)
            preview.open(row.server.url);
    };
    const handlers: ServerHandlers = {
        start: row => {
            setRefusal(undefined);

            void actions.start(row.server).then(async result => {
                // A tab that is not empty any more was loaded by the person, and is not ours to replace.
                if (!mounted.current) return;

                if (!result.ok) {
                    if (!result.cancelled) setRefusal({ name: row.server.name, message: result.message });

                    return;
                }

                // The row that started is a stale copy by now: the one that is running says where to go.
                const started = servers?.rows.find(candidate => candidate.server.name === row.server.name);

                if (started) await open(started);
            });
        },
        stop: row => void actions.stop(row.server),
        open: row => void open(row),
        output: row => void actions.showOutput(row.server),
    };

    let body: ReactNode = null;
    let hint: ReactNode = null;

    if (explanation !== undefined) {
        body = (
            <Text variant="sm" color="secondary" className={styles.note}>
                {explanation}
            </Text>
        );
    } else if (servers === undefined) {
        body = (
            <Text variant="sm" color="secondary" className={styles.note}>
                {m.desktop_connections_servers_are_available_once_the_worktree_is_made()}
            </Text>
        );
    } else if (servers.settled) {
        const { rows, problems } = servers;
        // What the tab can show is what opens in it: a command that names no address would answer a click with a terminal.
        const shown = rows.filter(row => serverType(row.server) !== 'command');
        // Nothing here to run or open: the project lists no entry, or only commands.
        const bare = servers.isEmpty || (rows.length > 0 && shown.length === 0);

        body = (
            <>
                {problems.map(problem => (
                    <div key={problem.file} className={styles.problem}>
                        <Text variant="sm">{m.desktop_connections_read_server_file({ file: problem.file })}</Text>
                        <Text variant="sm" color="secondary">
                            {problem.problem}
                        </Text>
                        <Button
                            variant="filled"
                            color="secondary"
                            size="xs"
                            onPress={() => void openFile(problem.file)}
                        >
                            {m.common_open_file()}
                        </Button>
                    </div>
                ))}
                {shown.length > 0 && (
                    <div className={styles.card}>
                        <GridList
                            aria-label={m.desktop_conversation_commands_and_links()}
                            size="sm"
                            keyboardNavigationBehavior="tab"
                        >
                            {shown.map(row => (
                                <ServerGridItem
                                    key={row.key}
                                    row={row}
                                    handlers={handlers}
                                    actions={rowActions}
                                    folder={folder}
                                    caption={
                                        refusal?.name === row.server.name && row.server.status === 'stopped'
                                            ? refusal.message
                                            : undefined
                                    }
                                />
                            ))}
                        </GridList>
                    </div>
                )}
                {bare && (
                    <div className={cn(styles.card, styles.emptyCard)}>
                        <Text variant="sm" color="secondary">
                            {m.desktop_connections_add_a_server_to_run_or_a_link_to_open()}
                        </Text>
                    </div>
                )}
                {servers.stale && (
                    <Text variant="xs" color="secondary" className={styles.note}>
                        {SERVERS_STALE_NOTE}
                    </Text>
                )}
                {rows.length === 0 && problems.length === 0 && !servers.isEmpty && (
                    <Text variant="xs" color="secondary" className={styles.note}>
                        {m.desktop_connections_couldn_t_load_the_servers()}
                    </Text>
                )}
            </>
        );

        // The button is there whenever there is a launch file to open or to configure: it opens the shared Edit menu.
        const settings = actions.canEdit !== false && place && (
            <CommandsEditTrigger place={place} servers={servers} actions={actions} isEmpty={servers.isEmpty}>
                {isOpen => (
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        iconOnly
                        aria-label={
                            servers.isEmpty
                                ? m.desktop_workspace_add_a_command_or_link()
                                : m.desktop_workspace_edit_commands_and_links()
                        }
                        tooltip={
                            servers.isEmpty
                                ? m.desktop_workspace_add_a_command_or_link()
                                : m.desktop_workspace_edit_commands_and_links()
                        }
                        tooltipDisabled={isOpen}
                    >
                        <Settings />
                    </Button>
                )}
            </CommandsEditTrigger>
        );

        hint =
            rows.length > 0 || servers.isEmpty ? (
                <Hint action={settings}>{m.desktop_connections_run_a_server_to_preview_your_app_or_enter_a_url()}</Hint>
            ) : problems.length > 0 ? (
                <Hint>{m.desktop_connections_fix_the_file_to_run_a_server_here_or_enter_a_url()}</Hint>
            ) : (
                <Hint>{m.desktop_connections_enter_a_url_to_preview_your_app()}</Hint>
            );
    }

    return (
        <section
            className={styles.overlay}
            data-browser-page-overlay={coversPage || undefined}
            aria-label={m.desktop_connections_new_tab()}
        >
            <div className={styles.body}>
                {hint}
                {body}
            </div>
        </section>
    );
}
