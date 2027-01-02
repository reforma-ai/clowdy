import { queryOne } from '../database';
import { BackendError } from '../errors';
import { findServiceUserKind } from '../store/serviceUsers';
import { assertChatOwner } from '../tasks/context';

import type { AutomationAuthor, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';
import type { BackendExecution } from '../tasks';

/** Who asks for something about the automations of a Space. */
export interface AutomationAsker {
    author: AutomationAuthor;
    /** The person's own session, and no device or agent in between. */
    inPerson: boolean;
}

/**
 * What a request needs. `read`: access to the Space. `run`: the same, by a person or an agent of theirs. `change`: an administrator, or an agent in a chat of an
 * administrator on that person's own device. `answer`: a person in person. `confirm`: an administrator in person.
 */
export type AutomationNeed = 'read' | 'run' | 'change' | 'answer' | 'confirm';

/** Decides who asks, and refuses when they may not. It is asked inside the transaction that does the work. */
export async function askerOf(
    tx: BackendTransaction,
    store: BackendStore,
    machines: BackendMachines,
    principal: BackendPrincipal,
    spaceId: string,
    execution: BackendExecution,
    need: AutomationNeed
): Promise<AutomationAsker> {
    const { space, machine } = await store.spaceFor(tx, principal, spaceId).catch(error => {
        // Somebody without access does not learn that the Space is there.
        if (error instanceof BackendError && error.code === 'forbidden')
            throw new BackendError('not_found', 'Space not found');
        throw error;
    });
    if (principal.kind === 'client') {
        if (need === 'change' || need === 'confirm') await store.assertTeamAdmin(tx, principal, space.teamId);
        return { author: { kind: 'person', ...(await nameOf(tx, principal.userId)) }, inPerson: true };
    }
    if (need === 'answer') throw new BackendError('forbidden', 'Only a person can answer, in the app');
    if (!machine || need === 'confirm') throw new BackendError('forbidden', 'Only an admin can do this in the app');
    // The device names the owner of the chat when it is somebody else than its own owner.
    const userId = execution.ownerUserId ?? machine.ownerUserId;
    if (!execution.chatId) throw new BackendError('forbidden', 'The device names the chat of the agent');
    await assertChatOwner(store, machines, tx, machine.id, userId, spaceId);
    if (need !== 'read' && (await findServiceUserKind(tx, userId)))
        throw new BackendError('forbidden', 'An agent of the Automations account can only read automations');
    if (need === 'change') {
        // Only the owner of the device stands behind what it says. Nobody else's rights are lent to it.
        if (userId !== machine.ownerUserId)
            throw new BackendError('forbidden', 'Only an agent on your own device can change automations');
        await store.assertTeamAdmin(tx, { backendId: store.backendId, kind: 'client', userId }, space.teamId);
    }
    return {
        author: { kind: 'agent', ...(await nameOf(tx, userId)), chatId: execution.chatId },
        inPerson: false,
    };
}

async function nameOf(tx: BackendTransaction, userId: string): Promise<{ userId: string; name: string }> {
    const user = await queryOne<{ name: string }>(tx, 'SELECT name FROM users WHERE id=$1', [userId]);
    return { userId, name: user?.name ?? '' };
}
