import { GridListItem, RowActionButton, RowControls } from '@clowdy/components/List';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { Play, Stop } from '@clowdy/icons/12';
import { ArrowUpRight, Link, Server, Terminal } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';

import { StatusDot } from '../../shared';
import { SiteIcon } from '../browser/SiteIcon';
import { ServerPreview } from './ServerPreview';
import styles from './ServerRow.module.css';
import {
    SERVER_CONTROL_GLYPH,
    type ServerType,
    serverAddress,
    serverCaption,
    serverDotTone,
    serverNote,
    serverType,
} from './serverRows';

import type { ServerInfo, ServerStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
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

/**
 * The controls of each state, in the order they are drawn after Show output (which every row that has a terminal draws first): Play or Stop stays last, at the row's edge, where the eye
 * looks for it. An entry that cannot run has Play too, off. Open is not here: a press on the row of a server that answers opens it, so a button for the same would only repeat the row.
 */
const CONTROLS = {
    stopped: ['start'],
    starting: ['stop'],
    running: ['stop'],
    external: [],
    finished: ['start'],
    failed: ['start'],
    invalid: ['start'],
} as const satisfies Record<ServerStatus, readonly ControlKind[]>;

/** What a press on the row itself does: the row's own first action. Nothing for a row that is on its way, cannot run, or has an address that this window cannot open (`openable`). */
export function serverPress(row: ServerRow, openable = true): 'open' | 'start' | undefined {
    if (row.canOpen && openable) return 'open';

    return row.canStart ? 'start' : undefined;
}

/**
 * The icon that tells the three kinds of entry apart at a glance: a server, a command that runs in a terminal, a link to an address. A link wears the icon of its site once the browser has
 * shown that site's page (`siteIcons`), and the link mark until then.
 */
function typeIcon(server: ServerInfo, type: ServerType): ReactNode {
    switch (type) {
        case 'server':
            return <Server />;
        case 'command':
            return <Terminal />;
        case 'link':
            return <SiteIcon url={server.url} fallback={<Link />} />;
    }
}

/**
 * A text of a row that shimmers while the server is on its way up, as the running agents' titles do, in place of a bar: the caption when the row has one, the name when it does not (a compact
 * row has no caption in a plain state), so the row says that it is starting without taking a line of its own.
 */
function Busy({ busy, className, children }: { busy: boolean; className: string; children: string }) {
    return busy ? (
        <Shimmer className={cn(className, styles.busy)} duration={1}>
            {children}
        </Shimmer>
    ) : (
        <span className={className}>{children}</span>
    );
}

/** The name of a server, cut with an ellipsis when it is too long. What else there is to know of it is in the card that opens when the row is hovered (`ServerPreview`). */
export function ServerName({ server, busy = false }: { server: ServerInfo; busy?: boolean }) {
    return (
        <Busy busy={busy} className={styles.name}>
            {server.name}
        </Busy>
    );
}

/** A server row's caption: one line, cut with an ellipsis when it is too long, and read whole in the card of the row. */
function ServerCaption({ children, busy }: { children: string; busy: boolean }) {
    return (
        <Busy busy={busy} className={styles.caption}>
            {children}
        </Busy>
    );
}

function Control({
    kind,
    row,
    handlers,
    actions,
    size,
}: {
    kind: ControlKind;
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
    size: 'xs' | 'sm';
}) {
    const { name } = row.server;

    switch (kind) {
        case 'start':
            return (
                <RowActionButton
                    size={size}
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
                    size={size}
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
                    size={size}
                    data-action="open"
                    // Only a link has the button: it has nothing else to say that it leaves for its address, where a server's whole row opens it.
                    icon={<ArrowUpRight />}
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
                    size={size}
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

/**
 * The address of a server with a dot before it: green while the port answers, red when the server ended on its own, grey otherwise. A link has no dot: it is not run, so there is no state to show.
 * A compact row (Info, the Terminal tab's list) keeps the dot and leaves the address out, as every row does when there is little room: the card of the row has it.
 */
function ServerAddress({ server, compact }: { server: ServerInfo; compact: boolean }) {
    const address = serverAddress(server);

    if (address === undefined) return null;

    return (
        <span className={styles.address}>
            {server.kind !== 'link' && <StatusDot size="sm" tone={serverDotTone(server.status)} />}
            {!compact && (
                <Text variant="sm" color="secondary" className={styles.addressText}>
                    {address}
                </Text>
            )}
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
    // A link has Open and nothing else; an address that cannot be used shows it off. Any other row has Show output first whenever it has a terminal, then what its state allows.
    const kinds: readonly ControlKind[] =
        server.kind === 'link'
            ? ['open']
            : [...(row.canShowOutput ? (['output'] as const) : []), ...CONTROLS[server.status]];

    return (
        <>
            {/* A link has its address under its name, where a server has what it is doing, and none at its end; a compact row has no address text at all. */}
            {server.kind !== 'link' && <ServerAddress server={server} compact={compact} />}
            <RowControls className={styles.controls}>
                {kinds.map(kind => (
                    <Control
                        key={kind}
                        kind={kind}
                        row={row}
                        handlers={handlers}
                        actions={actions}
                        size={compact ? 'xs' : 'sm'}
                    />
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
    /** The folder of the place, for the card of the row: what it says of where the server runs is the folder with the entry's own `cwd` below it. */
    folder?: string;
    /** One line while the server is in a plain state: the name, the address with its dot and the buttons, and no caption such as `Not running`. A second line comes only when there is something to say (`serverNote`). */
    compact?: boolean;
}

/** A server as a row of a `GridList`: a press on the row is its own first action, and a row with nothing to press has no hover plate. */
export function ServerGridItem({ row, handlers, actions, caption, folder, compact = false }: ServerItemOptions) {
    const { server } = row;
    const press = serverPress(row, actions.whyNotOpen(server) === undefined);
    const type = serverType(server);
    const text = caption ?? (compact ? serverNote(row) : serverCaption(row));
    // A server on its way up shimmers its caption, or its name when the row has no caption: the toast of the start has the bar.
    const starting = server.status === 'starting' || row.pending === 'start';

    return (
        <GridListItem
            id={row.key}
            textValue={server.name}
            className={cn(styles.row, compact && styles.compact, text === undefined && styles.single)}
            icon={typeIcon(server, type)}
            // Two lines in every state, so the row keeps its height; the icon is level with the middle of both. A compact row has them only when it has something to say.
            stacked={text !== undefined}
            data-align="center"
            data-status={server.status}
            data-server-type={type}
            data-testid="server-row"
            data-server-row=""
            data-pressable={press !== undefined || undefined}
            description={text === undefined ? undefined : <ServerCaption busy={starting}>{text}</ServerCaption>}
            onAction={press && (() => handlers[press](row))}
            endAffix={<ServerEnd row={row} handlers={handlers} actions={actions} compact={compact} />}
            plateless={press === undefined}
        >
            <ServerName server={server} busy={starting && text === undefined} />
            <ServerPreview row={row} folder={folder} caption={caption} />
        </GridListItem>
    );
}
