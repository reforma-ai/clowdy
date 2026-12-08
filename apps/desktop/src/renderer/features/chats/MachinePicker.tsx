import { Menu, MenuHeader, MenuItem, MenuSection, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { ChevronDown } from '@clowdy/icons/10';

import { backends } from '../backends/backendsStore';
import { groupMachines, isThisComputer } from '../backends/backendsView';
import { useMachinesPolling } from '../backends/MachinesPage';
import { remoteEnvironments } from '../remote/remoteStore';
import { thisComputerName } from '../remote/remoteView';
import { ComposerPill } from './ComposerPill';

import type { Backends } from '../backends/backendsStore';

/** The active daemon owns chat creation. Directory machines have no chat dispatch contract. */
export function MachinePicker({ store = backends }: { store?: Backends }) {
    useMachinesPolling(store);
    const active =
        remoteEnvironments.bridge && !remoteEnvironments.state
            ? 'Current machine'
            : remoteEnvironments.remote
              ? (remoteEnvironments.active?.name ?? 'Current server')
              : thisComputerName();

    return (
        <MenuTrigger>
            <ComposerPill aria-label={`Machine: ${active}`}>
                {active} <ChevronDown aria-hidden />
            </ComposerPill>
            <Popover placement="top start" spacing="xs" width={300}>
                <PopoverScroll maxHeight={360}>
                    <Menu aria-label="Chat machine" selectionMode="single" selectedKeys={['active']}>
                        <MenuItem id="active" text={active} />
                        {(store.readFailed ? [] : store.connected).flatMap(connection => {
                            const directory = store.directories.get(connection.id);
                            if (!directory || directory.error) return [];
                            return groupMachines(directory.machines, directory.teams).map(group => (
                                <MenuSection
                                    key={`${connection.id}:${group.teamId}`}
                                    aria-label={`${group.title} (${connection.name})`}
                                >
                                    <MenuHeader>{`${group.title} (${connection.name})`}</MenuHeader>
                                    {group.machines.map(machine => {
                                        const current =
                                            !store.workerFailed &&
                                            isThisComputer(machine, connection.backendId, store.worker.memberships);
                                        return (
                                            <MenuItem
                                                key={machine.id}
                                                id={JSON.stringify([connection.id, machine.id])}
                                                text={machine.name}
                                                description={
                                                    current
                                                        ? 'Current daemon'
                                                        : machine.online
                                                          ? 'Chat routing unavailable'
                                                          : 'Offline'
                                                }
                                                isDisabled
                                            />
                                        );
                                    })}
                                </MenuSection>
                            ));
                        })}
                        <MenuSection aria-label="Availability">
                            <MenuItem
                                id="availability"
                                text={
                                    !store.bridge
                                        ? 'Machine directory unavailable'
                                        : store.readFailed ||
                                            store.workerFailed ||
                                            [...store.directories.values()].some(d => d.error)
                                          ? "Couldn't refresh machines"
                                          : !store.loaded ||
                                              store.connected.some(connection => !store.directories.has(connection.id))
                                            ? 'Loading machines…'
                                            : 'Other machines cannot start chats yet'
                                }
                                isDisabled
                            />
                        </MenuSection>
                    </Menu>
                </PopoverScroll>
            </Popover>
        </MenuTrigger>
    );
}
