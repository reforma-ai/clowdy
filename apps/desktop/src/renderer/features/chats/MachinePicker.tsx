import { Menu, MenuHeader, MenuItem, MenuSection, MenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { ChevronDown } from '@clowdy/icons/10';

import { backends } from '../backends/backendsStore';
import { groupMachines, isThisComputer } from '../backends/backendsView';
import { linkedSharedChats, linkedSpaceChoice } from '../backends/linkedSharedChats';
import { useMachinesPolling } from '../backends/MachinesPage';
import { chatMachineBlock } from '../backends/sharedChatMachines';
import { remoteEnvironments } from '../remote/remoteStore';
import { thisComputerName } from '../remote/remoteView';
import { ComposerPill } from './ComposerPill';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from '../backends/backendsStore';

/** The backend a group of machines is on, in a phrase: the local one is this computer's own. */
const backendLabel = (connection: BackendConnection): string =>
    connection.kind === 'local' ? 'this computer' : connection.name;

/**
 * The active daemon owns chat creation in a local Space. Directory machines take chats only through a backend Space's own chat
 * route (`SharedChatStart`), which pins the chat in that backend. In a project linked to a backend Space, a machine of that backend
 * that can take a chat opens the Space's shared chats on the new-chat form with it; nothing here sends to another machine.
 */
export function MachinePicker({ store = backends, projectId }: { store?: Backends; projectId?: string }) {
    useMachinesPolling(store);
    const isCurrent = (machine: BackendMachineView, connection: BackendConnection) =>
        !store.workerFailed && isThisComputer(machine, connection.backendId, store.worker.memberships);
    const connections = store.readFailed ? [] : store.connected;
    const hasOtherMachine = connections.some(connection => {
        const directory = store.directories.get(connection.id);
        return directory && !directory.error && directory.machines.some(machine => !isCurrent(machine, connection));
    });
    if (!hasOtherMachine) return null;

    const active =
        remoteEnvironments.bridge && !remoteEnvironments.state
            ? 'Current machine'
            : remoteEnvironments.remote
              ? (remoteEnvironments.environmentName ?? 'Current server')
              : thisComputerName();
    const linked = projectId ? linkedSpaceChoice(projectId, '', store) : undefined;

    return (
        <MenuTrigger>
            <ComposerPill aria-label={`Machine: ${active}`}>
                {active} <ChevronDown aria-hidden />
            </ComposerPill>
            <Popover placement="top start" spacing="xs" width={300}>
                <PopoverScroll maxHeight={360}>
                    <Menu
                        aria-label="Chat machine"
                        selectionMode="single"
                        selectedKeys={['active']}
                        onSelectionChange={keys => {
                            if (keys === 'all' || !linked || !projectId) return;
                            const key = [...keys].find(item => item !== 'active');
                            if (typeof key !== 'string') return;
                            const [connectionId, machineId] = JSON.parse(key) as [string, string];
                            if (connectionId === linked.connection.id)
                                linkedSharedChats.show(projectId, linked, machineId);
                        }}
                    >
                        <MenuItem id="active" text={active} />
                        {connections.flatMap(connection => {
                            const directory = store.directories.get(connection.id);
                            if (!directory || directory.error) return [];
                            return groupMachines(directory.machines, directory.teams).map(group => (
                                <MenuSection
                                    key={`${connection.id}:${group.teamId}`}
                                    aria-label={`${group.title} on ${backendLabel(connection)}`}
                                >
                                    <MenuHeader>{`${group.title} on ${backendLabel(connection)}`}</MenuHeader>
                                    {group.machines.map(machine => {
                                        const current = isCurrent(machine, connection);
                                        const ofSpace = linked?.connection.id === connection.id;
                                        const block =
                                            ofSpace && !current
                                                ? chatMachineBlock(machine, linked.space.id, 'chat.create')
                                                : undefined;
                                        return (
                                            <MenuItem
                                                key={machine.id}
                                                id={JSON.stringify([connection.id, machine.id])}
                                                text={machine.name}
                                                description={
                                                    current
                                                        ? 'Current daemon'
                                                        : ofSpace
                                                          ? (block ?? 'Shared chat')
                                                          : !machine.online
                                                            ? 'Offline'
                                                            : linked
                                                              ? "Not this Space's backend"
                                                              : 'Start from a shared Space'
                                                }
                                                isDisabled={current || !ofSpace || Boolean(block)}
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
                                            : linked
                                              ? "This Space's machines start shared chats"
                                              : 'Other machines start chats from a shared Space'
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
