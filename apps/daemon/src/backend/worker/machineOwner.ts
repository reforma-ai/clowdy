import { gitProfile } from '../../git/memberIdentity';
import { backendFetch } from '../client';

import type { BackendIdentity } from '@clowdy/protocol';
import type { MemberProfile } from '../../db/memberProfiles';
import type { WorkerStore } from './store';

const TIMEOUT_MS = 5000;

/**
 * The name and email of the account this machine belongs to, from the first of its backends that knows them. `null` when it is paired with none or they all know no email, `undefined` when one did not
 * say: offline, or from before a machine could ask.
 */
export async function machineOwner(store: WorkerStore): Promise<MemberProfile | null | undefined> {
    const memberships = store.memberships();
    if (memberships.length === 0) return null;

    const asked = memberships.map(async membership => {
        try {
            const { user } = await backendFetch<BackendIdentity>(
                membership,
                '/v1/identity',
                {},
                {
                    method: 'GET',
                    contentType: 'application/json',
                    payload: undefined,
                    unreachable: 'The collaboration backend cannot be reached',
                    timeoutMs: TIMEOUT_MS,
                }
            );
            return user && gitProfile(user);
        } catch {
            return undefined;
        }
    });
    const profiles = await Promise.all(asked);

    return profiles.find(profile => profile) ?? (profiles.includes(undefined) ? undefined : null);
}
