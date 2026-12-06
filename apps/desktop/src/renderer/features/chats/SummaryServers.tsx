import { Button } from '@clowdy/components/Button';
import { Collapsible } from '@clowdy/components/Collapsible';
import {
    GridListItem,
    listBoxItemDataShow,
    Menu,
    MenuItem,
    MenuSeparator,
    MenuTrigger,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { Popover, PopoverScroll, useRowContextMenu } from '@clowdy/components/Popover';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import { Play, Stop } from '@clowdy/icons/12';
import { ArrowUpRight, AttentionCircle, More, Rows, Terminal } from '@clowdy/icons/14';

import { useProjectState, useRootStore } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { SERVERS_EXTERNAL_NOTE, SERVERS_STALE_NOTE } from '../servers/serversStore';
import { useServers } from '../servers/useServers';
import { ComposerBannerList } from './ComposerBanner';
import { SummaryGroup } from './SummaryRow';
import styles from './SummaryServers.module.css';

import type { ProjectId, ServerFileProblem, ServerInfo } from '@clowdy/protocol';
import type { ServerRow } from '../servers/serversStore';
import type { ServerActions } from '../servers/useServers';
import type { Place } from '../sidePanel/currentPlace';

/** What a server's address looks like in a row: the daemon's `url` without its scheme (`localhost:3000`). The window never builds an address from the port. */
function addressOf(url: string | null): string | undefined {
    if (url === null) return undefined;

    const text = url.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').replace(/\/$/, '');

    return text === '' ? undefined : text;
}

/** The line under a server's name, when its state has something to say that the controls do not. */
function noteOf({ status, problem, changed }: ServerInfo): string | undefined {
    if (status === 'failed' || status === 'invalid') return problem ?? undefined;

    // What holds the port when the daemon knows (a server of its own in another place), else that it is not Clowdy's.
    if (status === 'external') return problem ?? SERVERS_EXTERNAL_NOTE;

    // A server that keeps starting says that nothing answers on its port.
    if (status === 'starting' && problem !== null) return problem;

    if (changed && (status === 'starting' || status === 'running')) return 'Edited since it started';

    return undefined;
}

type MenuAction = 'open' | 'output' | 'start' | 'stop';

/** What the row's menu offers in its state, in the order it shows. */
function menuActionsOf(row: ServerRow): MenuAction[] {
    return [
        ...(row.canOpen ? (['open'] as const) : []),
        ...(row.canShowOutput ? (['output'] as const) : []),
        ...(row.canStart ? (['start'] as const) : []),
        ...(row.canStop ? (['stop'] as const) : []),
    ];
}

/** What a hover on a server's name tells: the command that would run and the folder it runs in. */
function ServerTip({ server }: { server: ServerInfo }) {
    return (
        <span className={styles.tip}>
            <Text variant="code" color="inherit">
                {server.command}
            </Text>
            <span>{server.cwd === '' ? 'In the project folder' : `In ${server.cwd}`}</span>
        </span>
    );
}

/** The actions of a row in a menu: the "…" button's and the right click's. */
function ServerMenu({ row, actions, onDone }: { row: ServerRow; actions: ServerActions; onDone?: () => void }) {
    const { server } = row;
    const available = menuActionsOf(row);
    const isOpenable = actions.whyNotOpen(server) === undefined;
    const run = (action: MenuAction) => {
        onDone?.();

        if (action === 'open') void actions.open(server, 'new-tab');
        else if (action === 'output') void actions.showOutput(server);
        else if (action === 'start') void actions.start(server);
        else void actions.stop(server);
    };

    return (
        <PopoverScroll>
            <Menu aria-label={`Actions for ${server.name}`} size="sm" onAction={key => run(key as MenuAction)}>
                {available.includes('open') && (
                    <MenuItem id="open" icon={<ArrowUpRight />} isDisabled={!isOpenable} textValue="Open">
                        Open
                    </MenuItem>
                )}
                {available.includes('output') && (
                    <MenuItem id="output" icon={<Terminal />} textValue="Show output">
                        Show output
                    </MenuItem>
                )}
                {available.length > 1 && (available.includes('start') || available.includes('stop')) && (
                    <MenuSeparator />
                )}
                {available.includes('start') && (
                    <MenuItem
                        id="start"
                        icon={
                            <span className={styles.menuIcon}>
                                <Play />
                            </span>
                        }
                        textValue="Play"
                    >
                        Play
                    </MenuItem>
                )}
                {available.includes('stop') && (
                    <MenuItem
                        id="stop"
                        icon={
                            <span className={styles.menuIcon}>
                                <Stop />
                            </span>
                        }
                        textValue="Stop"
                    >
                        Stop
                    </MenuItem>
                )}
            </Menu>
        </PopoverScroll>
    );
}

/**
 * The one control of a row: Play for a server that is not running (and again for one that failed), a Stop square while it starts or runs. Nothing for a server that something else runs
 * or an entry that cannot run. A start or a stop that is on its way spins in the same place.
 */
function ServerControl({ row, actions }: { row: ServerRow; actions: ServerActions }) {
    const { server, pending } = row;
    const { name } = server;

    if (server.status === 'stopped' || server.status === 'failed')
        return (
            <RowControls className={styles.slot}>
                <RowActionButton
                    icon={<Play />}
                    label={`Play ${name}`}
                    tooltip="Play"
                    isPending={pending === 'start'}
                    onPress={() => void actions.start(server)}
                />
            </RowControls>
        );

    if (server.status === 'starting' || server.status === 'running')
        return (
            <RowControls className={styles.slot}>
                <RowActionButton
                    icon={<Stop />}
                    label={`Stop ${name}`}
                    tooltip="Stop"
                    isPending={pending === 'stop'}
                    onPress={() => void actions.stop(server)}
                />
            </RowControls>
        );

    // Room for the control a row of its state does not have, so the addresses of all the rows end at one line.
    return <span className={styles.slot} aria-hidden />;
}

/** One server of the place: its icon, name and address, and the control for its state. A press on a server that runs opens it. */
function ServerItem({ row, actions }: { row: ServerRow; actions: ServerActions }) {
    const { server } = row;
    const address = addressOf(server.url);
    const note = noteOf(server);
    const isOpenable = row.canOpen && actions.whyNotOpen(server) === undefined;
    const hasMenu = menuActionsOf(row).length > 0;
    const hasTip = server.command !== '';
    const name = server.status === 'starting' ? <Shimmer duration={1}>{server.name}</Shimmer> : server.name;

    return (
        <GridListItem
            id={row.key}
            textValue={server.name}
            className={styles.server}
            data-testid="server-row"
            data-status={server.status}
            data-has-menu={hasMenu || undefined}
            data-pressable={isOpenable || undefined}
            plateless={server.status === 'invalid' || undefined}
            onAction={isOpenable ? () => void actions.open(server, 'new-tab') : undefined}
            icon={<Rows />}
            endAffix={
                <>
                    {address && (
                        <Text variant="xs" color="secondary" className={styles.address}>
                            {address}
                        </Text>
                    )}
                    {hasMenu && (
                        <RowControls className={styles.more}>
                            <MenuTrigger>
                                <RowActionButton
                                    className={styles.moreButton}
                                    data-show={listBoxItemDataShow.itemBoth}
                                    icon={<More />}
                                    label={`More for ${server.name}`}
                                    tooltip="More"
                                />
                                <Popover placement="bottom end" spacing="xs" width={220}>
                                    <ServerMenu row={row} actions={actions} />
                                </Popover>
                            </MenuTrigger>
                        </RowControls>
                    )}
                    <ServerControl row={row} actions={actions} />
                </>
            }
        >
            <Text slot="label" variant="xs" className={styles.label}>
                {hasTip ? (
                    <Tooltip nonInteractiveTrigger placement="top start" content={<ServerTip server={server} />}>
                        <span className={styles.name}>{name}</span>
                    </Tooltip>
                ) : (
                    <span className={styles.name}>{name}</span>
                )}
                {note && (
                    <span className={styles.note} title={note}>
                        {note}
                    </span>
                )}
            </Text>
        </GridListItem>
    );
}

/** A launch file the daemon could not use: what it could not read, why, and a way to the file. */
function FileProblemItem({ problem, onOpen }: { problem: ServerFileProblem; onOpen: (file: string) => void }) {
    const { file } = problem;

    return (
        <GridListItem
            id={`problem:${file}`}
            textValue={`Couldn’t read ${file}`}
            className={styles.problem}
            data-testid="server-file-problem"
            onAction={() => onOpen(file)}
            icon={<AttentionCircle />}
            endAffix={
                <RowControls>
                    <Button
                        size="xs"
                        variant="ghost"
                        color="secondary"
                        data-show={listBoxItemDataShow.itemBoth}
                        onPress={() => onOpen(file)}
                    >
                        Open file
                    </Button>
                </RowControls>
            }
        >
            <Text slot="label" variant="xs" color="secondary" className={styles.label}>
                <span className={styles.name}>Couldn’t read {file}</span>
                <span className={styles.note} title={problem.problem}>
                    {problem.problem}
                </span>
            </Text>
        </GridListItem>
    );
}

function ServerRows({
    rows,
    problems,
    actions,
    projectId,
    place,
}: {
    rows: ServerRow[];
    problems: ServerFileProblem[];
    actions: ServerActions;
    projectId: ProjectId;
    place: Place;
}) {
    const root = useRootStore();
    const menuRows = new Map(rows.filter(row => menuActionsOf(row).length > 0).map(row => [row.key, row]));
    const contextMenu = useRowContextMenu({ rowSelector: '[role="row"][data-key]', isKnown: key => menuRows.has(key) });
    const menuRow = contextMenu.rowKey === undefined ? undefined : menuRows.get(contextMenu.rowKey);
    const openFile = async (file: string) => {
        if (!(await openInFiles(root, projectId, place, file)))
            toast.error({ title: 'Couldn’t open the file', message: file });
    };

    return (
        <div {...contextMenu.areaProps}>
            <Collapsible as="Fragment" defaultOpen>
                <ComposerBannerList label="Servers">
                    {rows.map(row => (
                        <ServerItem key={row.key} row={row} actions={actions} />
                    ))}
                    {problems.map(problem => (
                        <FileProblemItem key={problem.file} problem={problem} onOpen={file => void openFile(file)} />
                    ))}
                </ComposerBannerList>
            </Collapsible>
            {contextMenu.isOpen && menuRow && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs" width={220}>
                    <ServerMenu row={menuRow} actions={actions} onDone={contextMenu.close} />
                </Popover>
            )}
        </div>
    );
}

/**
 * The project's preview servers, as the last group of Info: each server of the chat's place (`.clowdy/launch.json` and `.claude/launch.json`, merged by the daemon) with its address and
 * the control for its state, and a row for a launch file that could not be read. The group is drawn only when there is something to list, so a project with no launch files shows
 * nothing, and nothing before the first read ends. On a remote host it says in one phrase that servers are not available there, and draws no row or control.
 * The list is read for as long as the group is drawn, which is as long as Info is (`useServers`), so nothing is read while Info is shut.
 */
export function SummaryServers({ place }: { place: Place }) {
    const project = useProjectState();
    const { explanation, servers, actions } = useServers(project.id, place);

    if (explanation !== undefined)
        return (
            <SummaryGroup title="Servers">
                <Text variant="xs" color="secondary" className={styles.explanation}>
                    {explanation}
                </Text>
            </SummaryGroup>
        );

    if (!servers?.settled) return null;

    const { rows, problems } = servers;

    if (rows.length === 0 && problems.length === 0) return null;

    return (
        <SummaryGroup title="Servers">
            <ServerRows rows={rows} problems={problems} actions={actions} projectId={project.id} place={place} />
            {servers.stale && (
                <Text variant="xs" color="secondary" className={styles.explanation}>
                    {SERVERS_STALE_NOTE}
                </Text>
            )}
        </SummaryGroup>
    );
}
