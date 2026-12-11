import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Server, Settings } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { useOptionalProjectState } from '../../stores/hooks';
import { ServerGridItem, type ServerHandlers } from '../servers/ServerRow';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { useServers } from '../servers/useServers';
import { type Place, placePath } from '../sidePanel/currentPlace';
import { useChatWorkspace } from '../sidePanel/workspaceTarget';
import styles from './TerminalCommands.module.css';

/**
 * The commands of the place, as the content of the popover the Terminal tab opens: each entry that runs a command (a server with a port or a command with none), with the control for its state, and
 * a row that opens the launch file. A link is no command, so none is listed. Mounted only while the popover is open, so the list is read only then. Play shows the command's terminal at once, in this
 * tab: that is where the person is looking. A server that runs can still be opened in the browser, as Info does.
 */
export const TerminalCommandsContent = observer(function TerminalCommandsContent({
    place,
    close,
}: {
    place: Place;
    close: () => void;
}) {
    const project = useOptionalProjectState();
    const scope = useChatWorkspace();
    const selectedPlace = scope?.target.place ?? place;
    const { explanation, servers, actions } = useServers(project?.id, selectedPlace);
    const handlers: ServerHandlers = {
        start: row => {
            close();
            void actions.start(row.server, { showOutput: true });
        },
        // Stop is quick and its answer is the row's own: the popover stays to show it.
        stop: row => void actions.stop(row.server),
        open: row => {
            close();
            void actions.open(row.server, 'new-tab');
        },
        output: row => {
            close();
            void actions.showOutput(row.server);
        },
    };

    if (explanation !== undefined)
        return (
            <Text variant="xs" color="secondary" className={styles.note}>
                {explanation}
            </Text>
        );

    const rows = servers?.settled ? servers.rows.filter(row => row.server.kind === 'server') : [];

    return (
        <GridList aria-label="Commands" size="sm" keyboardNavigationBehavior="tab">
            {rows.map(row => (
                <ServerGridItem
                    key={row.key}
                    row={row}
                    handlers={handlers}
                    actions={actions}
                    folder={placePath(selectedPlace)}
                    compact
                />
            ))}
            {servers?.stale && (
                <GridListItem id="stale" isDisabled textValue={SERVERS_STALE_NOTE}>
                    {SERVERS_STALE_NOTE}
                </GridListItem>
            )}
            {actions.canEdit !== false && (
                <GridListItem
                    id="edit"
                    textValue="Edit commands and links"
                    icon={<Settings />}
                    onAction={() => {
                        close();
                        void actions.addServer('Couldn’t open the launch file');
                    }}
                >
                    {rows.length === 0 ? 'Add a command or link' : 'Edit commands and links'}
                </GridListItem>
            )}
        </GridList>
    );
});

/** The button at the end of the Terminal tab's strip, before the one that closes the panel, that opens the place's commands. */
export function TerminalCommandsButton({ place }: { place: Place }) {
    const [isOpen, setIsOpen] = useState(false);

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label="Commands"
                tooltip="Commands"
                tooltipPlacement="bottom"
                tooltipDisabled={isOpen}
            >
                <Server aria-hidden="true" />
            </Button>
            <Popover placement="bottom end" spacing="xs" width={340} aria-label="Commands">
                <TerminalCommandsContent place={place} close={() => setIsOpen(false)} />
            </Popover>
        </PopoverTrigger>
    );
}
