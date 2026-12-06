import { Button } from '@clowdy/components/Button';
import { Menu, MenuHeader, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Server } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { serverCaption } from '../servers/serverRows';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { ServerEnd, type ServerHandlers, ServerName, serverPress, useBrowserServers, wrapped } from './BrowserServers';

import type { ServerRow } from '../servers/serversStore';
import type { ServerActions } from '../servers/useServers';

function ServerMenuItem({
    row,
    handlers,
    actions,
}: {
    row: ServerRow;
    handlers: ServerHandlers;
    actions: ServerActions;
}) {
    const { server } = row;
    const press = serverPress(row);

    return (
        <MenuItem
            id={row.key}
            textValue={server.name}
            icon={<Server />}
            // Two lines in every state, so the row keeps its height; the icon is level with the middle of both. The item shows the whole caption in a tooltip when it is cut.
            stacked
            data-align="center"
            description={serverCaption(row)}
            // A row with nothing to do says its state and stays: a press on it would only close the menu.
            shouldCloseOnSelect={press !== undefined}
            onAction={press && (() => handlers[press](row))}
            endAffix={<ServerEnd row={row} handlers={handlers} actions={actions} />}
        >
            <ServerName server={server} />
        </MenuItem>
    );
}

/**
 * The content of the Servers popover: the servers of the place the window works in, each with the control for its state, and Add server. Mounted only while the popover is open, so the list
 * is read only then. Playing a server waits until it answers and then loads it: in the selected tab when that is empty (`isEmptyTab`), else in a new one, so a page that is open stays.
 */
export function ServersMenuContent({ isEmptyTab, close }: { isEmptyTab: () => boolean; close: () => void }) {
    const { explanation, servers, actions, openFile } = useBrowserServers();

    const handlers: ServerHandlers = {
        start: row => {
            close();

            void actions.start(row.server).then(async result => {
                const started = servers?.rows.find(candidate => candidate.server.name === row.server.name);

                if (result.ok && started) await actions.open(started.server, isEmptyTab() ? 'navigate' : 'new-tab');
            });
        },
        // Stop is quick and its answer is the row's own: the menu stays to show it.
        stop: row => void actions.stop(row.server),
        open: row => {
            close();
            void actions.open(row.server, isEmptyTab() ? 'navigate' : 'new-tab');
        },
        output: row => {
            close();
            void actions.showOutput(row.server);
        },
    };

    if (explanation !== undefined)
        return (
            <Menu aria-label="Servers" size="sm" interactive={false} renderEmptyState={() => explanation}>
                {[]}
            </Menu>
        );

    const rows = servers?.settled ? servers.rows : [];
    const problems = servers?.settled ? servers.problems : [];

    return (
        <Menu aria-label="Servers" size="sm">
            <MenuSection aria-label="Servers">
                <MenuHeader>Servers</MenuHeader>
                {rows.map(row => (
                    <ServerMenuItem key={row.key} row={row} handlers={handlers} actions={actions} />
                ))}
                {problems.map(problem => (
                    <MenuItem
                        key={problem.file}
                        id={problem.file}
                        textValue={`Couldn’t read ${problem.file}`}
                        stacked
                        description={wrapped(problem.problem)}
                        onAction={() => void openFile(problem.file)}
                    >
                        {`Couldn’t read ${problem.file}`}
                    </MenuItem>
                ))}
                {servers?.stale && (
                    <MenuItem id="stale" isDisabled textValue={SERVERS_STALE_NOTE}>
                        {SERVERS_STALE_NOTE}
                    </MenuItem>
                )}
            </MenuSection>
            {(rows.length > 0 || problems.length > 0) && <MenuSeparator />}
            <MenuItem id="add" onAction={() => void actions.addServer()}>
                Add server
            </MenuItem>
        </Menu>
    );
}

/** The button after the address field that opens the Servers popover. `isEmptyTab` is asked when a server is opened, since the tab may have changed while it started. */
export function ServersMenuButton({ isEmptyTab }: { isEmptyTab: boolean }) {
    const [isOpen, setIsOpen] = useState(false);
    const empty = useRef(isEmptyTab);

    empty.current = isEmptyTab;

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label="Servers"
                tooltip="Servers"
                tooltipDisabled={isOpen}
            >
                <Server />
            </Button>
            <Popover placement="bottom end" spacing="xs" width={300}>
                <ServersMenuContent isEmptyTab={() => empty.current} close={() => setIsOpen(false)} />
            </Popover>
        </MenuTrigger>
    );
}
