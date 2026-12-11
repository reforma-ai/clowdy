import { groupMachines } from './backendsView';

import type { BackendMachineOp, BackendMachineView, BackendTeam } from '@clowdy/protocol';

/** Why a machine cannot take a routed chat operation now, or nothing when the backend may be asked. */
export function chatMachineBlock(
    machine: Pick<BackendMachineView, 'online' | 'capabilities' | 'spaceIds'>,
    spaceId: string,
    op: Extract<BackendMachineOp, 'chat.create' | 'chat.send' | 'chat.cancel' | 'chat.respond'>
): string | undefined {
    if (!machine.online) return 'Offline';
    if (!machine.capabilities?.ops.includes(op)) return "Can't run shared chats";
    // Only the owner sees the machine's Spaces; for anyone else the backend decides when asked.
    if (machine.spaceIds && !machine.spaceIds.includes(spaceId)) return 'Not added to this Space';
    return undefined;
}

export interface ChatMachineChoice {
    machine: BackendMachineView;
    block: string | undefined;
}

/**
 * The machines of the Space's own backend account, grouped as on the Machines page. Machine IDs belong to one backend, so
 * another backend's machines are never offered for this Space.
 */
export function chatMachineGroups(
    machines: readonly BackendMachineView[],
    teams: readonly BackendTeam[],
    spaceId: string
): { teamId: string | null; title: string; choices: ChatMachineChoice[] }[] {
    return groupMachines(machines, teams).map(group => ({
        teamId: group.teamId,
        title: group.title,
        choices: group.machines.map(machine => ({ machine, block: chatMachineBlock(machine, spaceId, 'chat.create') })),
    }));
}
