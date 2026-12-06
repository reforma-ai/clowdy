import { GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import { Play, Stop } from '@clowdy/icons/12';
import { Globe, Link, Server, Terminal } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';

import { StatusDot } from '../../shared';
import styles from './ServerRow.module.css';
import { SERVER_CONTROL_GLYPH, serverAddress, serverCaption, serverDotTone, serverNote } from './serverRows';

import type { ServerInfo, ServerStatus } from '@clowdy/protocol';
import type { ServerRow } from './serversStore';
import type { ServerActions } from './useServers';

/**
 * One server of a place, drawn the same on every surface that lists servers: the empty browser tab and the Info tab, both a `GridList`.
 * What differs between them is what the row's buttons do (`ServerHandlers`); the icon, the name with its command, the caption, the address with its dot
 * and the controls of each state are made here, so a change to a row is made once.
 */

/** What a row's controls do, for the surface that draws them: the card and Info each start, open and stop in their own way. */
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

/** The name of a server, with its command and the folder it runs in on hover: what a press on Play would run. A link says where it leads, whole, where the row has room only for its name. */
export function ServerName({ server }: { server: ServerInfo }) {
    const name = <span className={styles.name}>{server.name}</span>;

    // An entry with no command and no address has nothing to say on hover.
    if (server.command === '' && server.url === null) return name;

    return (
        <Tooltip
            nonInteractiveTrigger
            placement="top start"
            content={
                server.command === '' ? (
                    <div>{server.url}</div>
                ) : (
                    <>
                        <div>{server.command}</div>
                        <div>{server.cwd === '' ? 'In the project folder' : `In ${server.cwd}`}</div>
                    </>
                )
            }
        >
            {name}
        </Tooltip>
    );
}

/** A server row's caption: one line, cut with an ellipsis when it is too long, and read whole in the tooltip of the pointer. */
function ServerCaption({ children }: { children: string }) {
    return (
        <span className={styles.caption} title={children}>
            {children}
        </span>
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
                    size="sm"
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
                    size="sm"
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
                    size="sm"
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
                    size="sm"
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

/** The address of a server with a dot before it: green while the port answers, red when the server ended on its own, grey otherwise. A link has no dot: it is not run, so there is no state to show. */
function ServerAddress({ server }: { server: ServerInfo }) {
    const address = serverAddress(server);

    if (address === undefined) return null;

    return (
        <span className={styles.address} title={address}>
            {server.kind !== 'link' && <StatusDot size="sm" tone={serverDotTone(server.status)} />}
            <Text variant="sm" color="secondary" className={styles.addressText}>
                {address}
            </Text>
        </span>
    );
}

/** The end of a row: its address, what the server is doing and the buttons for what can be done. */
function ServerEnd({
    row,
    handlers,
    actions,
    compact,
}: {
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
    compact: boolean;
}) {
    const { server } = row;
    const starting = server.status === 'starting' || row.pending === 'start';
    // A link has Open and nothing else; an address that cannot be used shows it off.
    const kinds: readonly ControlKind[] = server.kind === 'link' ? ['open'] : CONTROLS[server.status];

    return (
        <>
            {/* A link has its address under its name, where a server has what it is doing, unless the row is compact and has nothing under its name. */}
            {(server.kind !== 'link' || compact) && <ServerAddress server={server} />}
            {starting && (
                <ProgressBar isIndeterminate aria-label={`Starting ${server.name}`} className={styles.progress} />
            )}
            <RowControls className={styles.controls}>
                {kinds.map(kind => (
                    <Control key={kind} kind={kind} row={row} handlers={handlers} actions={actions} />
                ))}
            </RowControls>
        </>
    );
}

interface ServerItemOptions {
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
    /** What the row says under the name in place of the caption of its state: a refusal of a start that the row would not show by itself. */
    caption?: string;
    /** One line while the server is in a plain state: the name, the address with its dot and the buttons, and no caption such as `Not running`. A second line comes only when there is something to say (`serverNote`). */
    compact?: boolean;
}

/** A server as a row of a `GridList`: a press on the row is its own first action, and a row with nothing to press has no hover plate. */
export function ServerGridItem({ row, handlers, actions, caption, compact = false }: ServerItemOptions) {
    const { server } = row;
    const press = serverPress(row);
    const text = caption ?? (compact ? serverNote(row) : serverCaption(row));

    return (
        <GridListItem
            id={row.key}
            textValue={server.name}
            className={cn(styles.row, text === undefined && styles.single)}
            icon={server.kind === 'link' ? <Link /> : <Server />}
            // Two lines in every state, so the row keeps its height; the icon is level with the middle of both. A compact row has them only when it has something to say.
            stacked={text !== undefined}
            data-align="center"
            data-status={server.status}
            data-testid="server-row"
            data-pressable={press !== undefined || undefined}
            description={text === undefined ? undefined : <ServerCaption>{text}</ServerCaption>}
            onAction={press && (() => handlers[press](row))}
            endAffix={<ServerEnd row={row} handlers={handlers} actions={actions} compact={compact} />}
            plateless={press === undefined}
        >
            <ServerName server={server} />
        </GridListItem>
    );
}
