import { queryOne } from '../database';
import { BackendError } from '../errors';
import { findServiceUserKind } from '../store/serviceUsers';
import { assertChatOwner } from '../tasks/context';

import type { AutomationAuthor, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';
import type { BackendExecution } from '../tasks';
import type { AskingAgent } from './origin';

/** Who asks for something about the automations of a Space. */
export interface AutomationAsker {
    author: AutomationAuthor;
    /** The person's own session, and no device or agent in between. */
    inPerson: boolean;
    /** The agent that asks for the person. */
    agent?: AskingAgent;
}

/**
 * What a request needs. `read`: access to the Space. `run`: the same, by a person or an agent of theirs. `change`: an administrator, or an agent in a chat of an
 * administrator on that person's own device. `answer`: a person in person. `confirm`: an administrator in person.
 */
export type AutomationNeed = 'read' | 'run' | 'change' | 'answer' | 'confirm';

/** Somebody without access does not learn that a Space is there: one that is missing and one that is not theirs have the same answer. */
export const hideSpace = (error: unknown): never => {
    if (error instanceof BackendError && ['forbidden', 'not_found'].includes(error.code) && !error.detail)
        throw new BackendError('not_found', 'Space not found');
    throw error;
};

async function requireTeamAdmin(
    tx: BackendTransaction,
    store: BackendStore,
    actor: BackendPrincipal,
    teamId: string,
    message: string
): Promise<void> {
    try {
        await store.assertTeamAdmin(tx, actor, teamId);
    } catch (error) {
        if (error instanceof BackendError && error.code === 'forbidden' && !error.detail)
            throw new BackendError('forbidden', message);
        throw error;
    }
}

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
    const { space, machine } = await store.spaceFor(tx, principal, spaceId).catch(hideSpace);
    if (principal.kind === 'client') {
        if (need === 'change')
            await requireTeamAdmin(
                tx,
                store,
                principal,
                space.teamId,
                'Only administrators of the Organization can change automations'
            );
        else if (need === 'confirm')
            await requireTeamAdmin(
                tx,
                store,
                principal,
                space.teamId,
                'Only administrators of the Organization can confirm automations'
            );
        return { author: { kind: 'person', ...(await nameOf(tx, principal.userId)) }, inPerson: true };
    }
    if (need === 'answer') throw new BackendError('forbidden', 'Only a person can answer, in the app');
    if (!machine || need === 'confirm')
        throw new BackendError(
            'forbidden',
            'Only administrators of the Organization can confirm automations in the app'
        );
    // The device names the owner of the chat when it is somebody else than its own owner.
    const userId = execution.ownerUserId ?? machine.ownerUserId;
    if (!execution.chatId) throw new BackendError('forbidden', 'The device must name the chat of the agent');
    await assertChatOwner(store, machines, tx, machine.id, userId, spaceId).catch(hideSpace);
    if (need !== 'read' && (await findServiceUserKind(tx, userId)))
        throw new BackendError('forbidden', 'An agent of the Automations account can only read automations');
    if (need === 'change') {
        // Only the owner of the device stands behind what it says. Nobody else's rights are lent to it.
        if (userId !== machine.ownerUserId)
            throw new BackendError('forbidden', 'Only an agent on your own device can change automations');
        await requireTeamAdmin(
            tx,
            store,
            { backendId: store.backendId, kind: 'client', userId },
            space.teamId,
            'Only administrators of the Organization can change automations'
        );
    }
    return {
        author: { kind: 'agent', ...(await nameOf(tx, userId)), chatId: execution.chatId },
        inPerson: false,
        agent: {
            machineId: machine.id,
            chatId: execution.chatId,
            ownerUserId: userId,
            automationRunId: execution.automationRunId,
        },
    };
}

async function nameOf(tx: BackendTransaction, userId: string): Promise<{ userId: string; name: string }> {
    const user = await queryOne<{ name: string }>(tx, 'SELECT name FROM users WHERE id=$1', [userId]);
    return { userId, name: user?.name ?? '' };
}
