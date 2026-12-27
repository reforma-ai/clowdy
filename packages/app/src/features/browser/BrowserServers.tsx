import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useOptionalProjectState, useOptionalRootStore } from '../../stores/hooks';
import { openInFiles } from '../files/openInFiles';
import { CommandsEditTrigger } from '../servers/CommandsEditMenu';
import { ServerGridItem, type ServerHandlers } from '../servers/ServerRow';
import { whyNotOpenRemoteServer } from '../servers/serverActions';
import { serverAddress, serverType } from '../servers/serverRows';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { type ServersView, useServers } from '../servers/useServers';
import { currentPlace, type Place, placePath } from '../sidePanel/currentPlace';
import { BrowserFavicon } from './BrowserFavicon';
import styles from './BrowserServers.module.css';
import { type RecentPage, recentPageUrl } from './browserHistory';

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

export type ServerTarget = { projectId: ProjectId; place: Place };

export function useBrowserServers(target?: ServerTarget, enabled = true): BrowserServersView {
    const root = useOptionalRootStore();
    const transport = usePlaceTransport();
    const project = useOptionalProjectState();
    const ui = project ? root?.projectUi(project.id) : root?.selectedProjectUi;
    const place = target?.place ?? (project && ui ? currentPlace(project, ui) : undefined);
    const projectId = target?.projectId ?? project?.id;
    const view = useServers(projectId, enabled ? place : undefined);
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

/** Pages opened in this Space, in recency order. */
export function BrowserRecentPages({ pages, open }: { pages: readonly RecentPage[]; open: (url: string) => void }) {
    if (!pages.length) return null;
    const shown = pages.slice(0, 6);
    const titles = new Map<string, number>();
    for (const page of shown) titles.set(page.title, (titles.get(page.title) ?? 0) + 1);

    return (
        <div className={styles.recent}>
            <Text as="h2" variant="heading-5" className={styles.recentHeading}>
                {m.desktop_connections_recently_opened()}
            </Text>
            <GridList aria-label={m.desktop_connections_recently_opened()} className={styles.list} size="sm">
                {shown.map(page => {
                    const host = URL.parse(page.url)?.host;
                    const address =
                        page.title === host || (titles.get(page.title) ?? 0) > 1 ? serverAddress(page) : host;
                    return (
                        <GridListItem
                            key={page.url}
                            id={page.url}
                            textValue={page.title}
                            icon={<BrowserFavicon src={page.favicon} />}
                            description={address === page.title ? undefined : address}
                            stacked
                            data-align="center"
                            onAction={() => open(page.url)}
                        >
                            {page.title}
                        </GridListItem>
                    );
                })}
            </GridList>
        </div>
    );
}

/**
 * A new tab offers project shortcuts and recent pages. A command without an address belongs in Info
 * and Terminal. With no native tab to cover, the page area remains available to an agent opening a tab.
 */
export function BrowserServersCard({
    mode = 'navigate',
    coversPage = true,
    preview,
    recent,
}: {
    mode?: OpenMode;
    coversPage?: boolean;
    preview?: ServerTarget & { open: (url: string) => void };
    recent?: Parameters<typeof BrowserRecentPages>[0];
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
    let add: ReactNode = null;
    let bare = false;
    let shortcutUrls: Set<string> | undefined;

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
        bare = shown.length === 0 && (servers.isEmpty || rows.length > 0);
        shortcutUrls = new Set(
            shown.map(row => recentPageUrl(row.server.url ?? '')?.href).filter(url => url !== undefined)
        );

        const addShortcut = actions.canEdit !== false && place && (
            <CommandsEditTrigger
                place={place}
                servers={servers}
                actions={actions}
                isEmpty={servers.isEmpty}
                placement={bare ? 'bottom start' : 'bottom end'}
            >
                <Button
                    variant="filled"
                    color={bare ? 'contrast' : 'secondary'}
                    size="xs"
                    aria-label={m.desktop_connections_add_shortcut()}
                    className={styles.add}
                >
                    <Plus aria-hidden="true" />
                    {bare ? m.desktop_connections_add_shortcut() : m.desktop_connections_add_shortcut_short()}
                </Button>
            </CommandsEditTrigger>
        );
        if (!bare) add = addShortcut;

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
                    <GridList
                        aria-label={m.desktop_connections_browser_shortcuts()}
                        className={styles.list}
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
                                showPreview={row.server.kind !== 'link' || row.server.status === 'invalid'}
                                caption={
                                    refusal?.name === row.server.name && row.server.status === 'stopped'
                                        ? refusal.message
                                        : undefined
                                }
                            />
                        ))}
                    </GridList>
                )}
                {bare && (
                    <div className={styles.empty}>
                        <Text variant="sm" color="secondary">
                            {m.desktop_connections_shortcuts_empty_hint()}
                        </Text>
                        {addShortcut}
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
    }

    const recentPages = recent?.pages.filter(page => !shortcutUrls?.has(page.url)) ?? [];

    return (
        <section
            className={styles.overlay}
            data-browser-page-overlay={coversPage || undefined}
            aria-label={m.desktop_connections_new_tab()}
        >
            {(body || recentPages.length > 0) && (
                <div className={styles.card} data-empty={(bare && recentPages.length === 0) || undefined}>
                    {body && (
                        <div className={styles.section}>
                            <div className={styles.header} data-empty={bare || undefined}>
                                <Text as="h2" variant="heading-5">
                                    {m.desktop_connections_browser_shortcuts()}
                                </Text>
                                {add}
                            </div>
                            {body}
                        </div>
                    )}
                    {recent && <BrowserRecentPages pages={recentPages} open={recent.open} />}
                </div>
            )}
        </section>
    );
}
