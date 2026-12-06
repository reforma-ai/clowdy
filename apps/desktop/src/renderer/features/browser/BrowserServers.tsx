import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import { Play, Stop } from '@clowdy/icons/12';
import { Globe, Server, Settings, Terminal } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useEffect, useRef, useState } from 'react';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { SERVER_CONTROL_GLYPH, serverCaption } from '../servers/serverRows';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { type ServerActions, type ServersView, useServers } from '../servers/useServers';
import { currentPlace } from '../sidePanel/currentPlace';
import styles from './BrowserServers.module.css';

import type { ServerInfo, ServerStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { OpenMode } from '../servers/serverActions';
import type { ServerRow } from '../servers/serversStore';

/** The servers of the place the window works in (the open chat's folder or worktree), for a surface of the browser, and a way to open one of its launch files. Read it from inside an observer. */
export interface BrowserServersView extends ServersView {
    /** Opens a launch file of the place in the Files tab, to read what is wrong with it. */
    openFile: (file: string) => Promise<void>;
}

export function useBrowserServers(): BrowserServersView {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const place = currentPlace(project, ui);
    const view = useServers(project.id, place);
    const openFile = async (file: string) => {
        if (!(await openInFiles(root, project.id, place, file))) toast.error({ message: `Couldn’t open ${file}` });
    };

    return { ...view, openFile };
}

/** What a row's controls do, for the surface that draws them: the card and the menu each start, open and stop in their own way. */
export interface ServerHandlers {
    start: (row: ServerRow) => void;
    stop: (row: ServerRow) => void;
    open: (row: ServerRow) => void;
    output: (row: ServerRow) => void;
}

type ControlKind = 'start' | 'stop' | 'open' | 'output';

/** The controls of each state, in the order they are drawn: Play stays last, at the row's edge, where the eye looks for it. An entry that cannot run has Play too, off. */
const CONTROLS = {
    stopped: ['start'],
    starting: ['stop'],
    running: ['open', 'stop'],
    external: ['open'],
    failed: ['output', 'start'],
    invalid: ['start'],
} as const satisfies Record<ServerStatus, readonly ControlKind[]>;

/** What a press on the row itself does: the row's own first action, as the controls draw it. Nothing for a row that is on its way or cannot run. */
export function serverPress(row: ServerRow): 'open' | 'start' | undefined {
    if (row.canOpen) return 'open';

    return row.canStart ? 'start' : undefined;
}

/** The name of a server, with its command and the folder it runs in on hover: what a press on Play would run. */
export function ServerName({ server }: { server: ServerInfo }) {
    return (
        <Tooltip
            nonInteractiveTrigger
            placement="top start"
            content={
                <>
                    {server.command !== '' && <div>{server.command}</div>}
                    <div>{server.cwd === '' ? 'In the project folder' : `In ${server.cwd}`}</div>
                </>
            }
        >
            <span>{server.name}</span>
        </Tooltip>
    );
}

function Control({
    kind,
    row,
    handlers,
    actions,
}: {
    kind: ControlKind;
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
}) {
    const { name } = row.server;

    switch (kind) {
        case 'start':
            return (
                <RowActionButton
                    data-action="start"
                    icon={<Play size={SERVER_CONTROL_GLYPH} />}
                    label={`Play ${name}`}
                    tooltip="Play"
                    isDisabled={!row.canStart}
                    onPress={() => handlers.start(row)}
                />
            );
        case 'stop':
            return (
                <RowActionButton
                    data-action="stop"
                    icon={<Stop size={SERVER_CONTROL_GLYPH} />}
                    label={`Stop ${name}`}
                    tooltip="Stop"
                    isDisabled={!row.canStop}
                    onPress={() => handlers.stop(row)}
                />
            );
        case 'open': {
            const why = actions.whyNotOpen(row.server);

            return (
                <RowActionButton
                    data-action="open"
                    icon={<Globe />}
                    label={`Open ${name}`}
                    tooltip="Open"
                    isDisabled={!row.canOpen || why !== undefined}
                    disabledReason={why}
                    onPress={() => handlers.open(row)}
                />
            );
        }
        case 'output':
            return (
                <RowActionButton
                    data-action="output"
                    icon={<Terminal />}
                    label={`Show output of ${name}`}
                    tooltip="Show output"
                    isDisabled={!row.canShowOutput}
                    onPress={() => handlers.output(row)}
                />
            );
    }
}

/** The end of a row: what its server is doing and the buttons for what can be done. Put it in the row's `endAffix`. */
export function ServerEnd({
    row,
    handlers,
    actions,
    withPort = false,
}: {
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
    withPort?: boolean;
}) {
    const { server } = row;
    const starting = server.status === 'starting' || row.pending === 'start';
    const kinds: readonly ControlKind[] = CONTROLS[server.status];

    return (
        <>
            {withPort && server.port !== null && (
                <Text variant="sm" color="secondary" className={styles.port}>
                    :{server.port}
                </Text>
            )}
            {starting && (
                <ProgressBar isIndeterminate aria-label={`Starting ${server.name}`} className={styles.progress} />
            )}
            <RowControls className={cn(styles.controls, withPort && styles.reserved)}>
                {kinds.map(kind => (
                    <Control key={kind} kind={kind} row={row} handlers={handlers} actions={actions} />
                ))}
            </RowControls>
        </>
    );
}

/** The title of the toast when the settings button cannot open the launch file. */
const EDIT_FAILURE = 'Couldn’t open the launch file';

/** A refusal of a start that the row would not show by itself: the server is where it was, and a toast alone is gone in a moment. */
interface Refusal {
    name: string;
    message: string;
}

function ServerCardRow({
    row,
    handlers,
    actions,
    refusal,
}: {
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
    refusal: Refusal | undefined;
}) {
    const { server } = row;
    const press = serverPress(row);
    const caption = refusal?.name === server.name && server.status === 'stopped' ? refusal.message : serverCaption(row);

    return (
        <GridListItem
            id={row.key}
            textValue={server.name}
            icon={<Server />}
            // Two lines in every state, so the row keeps its height; the icon is level with the middle of both.
            stacked
            data-align="center"
            description={<ServerCaption>{caption}</ServerCaption>}
            plateless={press === undefined}
            onAction={press && (() => handlers[press](row))}
            endAffix={<ServerEnd row={row} handlers={handlers} actions={actions} withPort />}
        >
            <ServerName server={server} />
        </GridListItem>
    );
}

/** A launch file's problem as a row's description: a phrase that explains what is wrong is read whole, so it wraps in place of being cut short. */
export function wrapped(note: string): ReactNode {
    return <span className={styles.wrapped}>{note}</span>;
}

/** A server row's caption: one line, cut with an ellipsis when it is too long, and read whole in the tooltip of the pointer. */
function ServerCaption({ children }: { children: string }) {
    return <span title={children}>{children}</span>;
}

/** The line that says what the tab is for, with its own control at the end when it has one. The text keeps the middle of the column: both sides are kept free for the control. */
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
 * What an empty browser tab shows in place of the blank page: a hint on what the tab is for, and under it the servers of the place the window works in, each with the control for its state,
 * in the middle of the page as one group. A card drawn over the page (`data-browser-page-overlay` hides the native view under it, as the welcome does), so it is mounted only while the tab is empty. Playing a server waits until it answers
 * and then loads it in this tab (`mode` `navigate`), or in a new one when no tab is there to take it, as on the new tab page of a draft (`new-tab`).
 */
export function BrowserServersCard({ mode = 'navigate' }: { mode?: OpenMode }) {
    const { explanation, servers, actions, openFile } = useBrowserServers();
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

    const handlers: ServerHandlers = {
        start: row => {
            setRefusal(undefined);

            void actions.start(row.server).then(async result => {
                // A tab that is not empty any more was loaded by the person, and is not ours to replace.
                if (!mounted.current) return;

                if (!result.ok) {
                    setRefusal({ name: row.server.name, message: result.message });

                    return;
                }

                // The row that started is a stale copy by now: the one that is running says where to go.
                const started = servers?.rows.find(candidate => candidate.server.name === row.server.name);

                if (started) await actions.open(started.server, mode);
            });
        },
        stop: row => void actions.stop(row.server),
        open: row => void actions.open(row.server, mode),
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
                Servers are available once the worktree is made
            </Text>
        );
    } else if (servers.settled) {
        const { rows, problems } = servers;

        body = (
            <>
                {problems.map(problem => (
                    <div key={problem.file} className={styles.problem}>
                        <Text variant="sm">Couldn’t read {problem.file}</Text>
                        <Text variant="sm" color="secondary">
                            {problem.problem}
                        </Text>
                        <Button
                            variant="filled"
                            color="secondary"
                            size="xs"
                            onPress={() => void openFile(problem.file)}
                        >
                            Open file
                        </Button>
                    </div>
                ))}
                {rows.length > 0 && (
                    <div className={styles.card}>
                        <GridList aria-label="Servers" size="sm" keyboardNavigationBehavior="tab">
                            {rows.map(row => (
                                <ServerCardRow
                                    key={row.key}
                                    row={row}
                                    handlers={handlers}
                                    actions={actions}
                                    refusal={refusal}
                                />
                            ))}
                        </GridList>
                    </div>
                )}
                {servers.isEmpty && (
                    <div className={styles.empty}>
                        <Button variant="filled" color="secondary" size="sm" onPress={() => void actions.addServer()}>
                            Add server
                        </Button>
                    </div>
                )}
                {servers.stale && (
                    <Text variant="xs" color="secondary" className={styles.note}>
                        {SERVERS_STALE_NOTE}
                    </Text>
                )}
                {rows.length === 0 && problems.length === 0 && !servers.isEmpty && (
                    <Text variant="xs" color="secondary" className={styles.note}>
                        Couldn’t load the servers
                    </Text>
                )}
            </>
        );

        hint =
            rows.length > 0 ? (
                <Hint
                    action={
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            className={styles.settings}
                            aria-label="Edit servers"
                            tooltip="Edit servers"
                            onPress={() => void actions.addServer(EDIT_FAILURE)}
                        >
                            <Settings />
                        </Button>
                    }
                >
                    Run a server to preview your app, or enter a URL
                </Hint>
            ) : servers.isEmpty ? (
                <Hint>Add a server to preview your app, or enter a URL</Hint>
            ) : problems.length > 0 ? (
                <Hint>Fix the file to run a server here, or enter a URL</Hint>
            ) : (
                <Hint>Enter a URL to preview your app</Hint>
            );
    }

    return (
        <section className={styles.overlay} data-browser-page-overlay aria-label="New tab">
            <div className={styles.body}>
                {hint}
                {body}
            </div>
        </section>
    );
}
