import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Server, Settings } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { useOptionalProjectState } from '../../stores/hooks';
import { CommandsEditMenu } from '../servers/CommandsEditMenu';
import { ServerGridItem, type ServerHandlers } from '../servers/ServerRow';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { useServers } from '../servers/useServers';
import { type Place, placePath } from '../sidePanel/currentPlace';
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
    const { explanation, servers, actions } = useServers(project?.id, place);
    const [editing, setEditing] = useState(false);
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

    if (editing) {
        return (
            <CommandsEditMenu
                place={place}
                servers={servers}
                actions={actions}
                isEmpty={servers?.isEmpty}
                autoFocus="first"
                onClose={close}
            />
        );
    }

    return (
        <GridList aria-label={m.desktop_workspace_commands()} size="sm" keyboardNavigationBehavior="tab">
            {rows.map(row => (
                <ServerGridItem
                    key={row.key}
                    row={row}
                    handlers={handlers}
                    actions={actions}
                    folder={placePath(place)}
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
                    className={rows.length > 0 ? styles.editSeparated : undefined}
                    icon={<Settings />}
                    onAction={() => setEditing(true)}
                >
                    {m.desktop_workspace_edit_commands_and_links()}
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
                aria-label={m.desktop_workspace_commands()}
                tooltip={m.desktop_workspace_commands()}
                tooltipPlacement="bottom"
                tooltipDisabled={isOpen}
            >
                <Server aria-hidden="true" />
            </Button>
            <Popover placement="bottom" spacing="xs" aria-label={m.desktop_workspace_commands()}>
                <TerminalCommandsContent place={place} close={() => setIsOpen(false)} />
            </Popover>
        </PopoverTrigger>
    );
}
