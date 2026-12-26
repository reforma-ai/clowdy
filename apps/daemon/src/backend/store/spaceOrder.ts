import { placeInOrder } from '@clowdy/protocol';

import { BackendError } from '../errors';

import type { BackendPrincipal, BackendSpace, BackendSpaceOrderInput } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';

const SCOPE = 'space-order';

async function savedOrder(tx: BackendTransaction, userId: string): Promise<string[]> {
    const row = await tx.one<{ value: string }>('SELECT value FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2', [
        SCOPE,
        userId,
    ]);

    return row ? (JSON.parse(row.value) as string[]) : [];
}

async function writeOrder(tx: BackendTransaction, userId: string, order: readonly string[]): Promise<void> {
    await tx.execute(
        `INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,1)
         ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value, revision=scoped_settings.revision+1`,
        [SCOPE, userId, JSON.stringify(order)]
    );
}

const sharedIds = (spaces: readonly BackendSpace[]) => spaces.filter(space => !space.personal).map(space => space.id);

/**
 * The Spaces the user reaches in the order they chose, those they have not placed after the others, by name. Each has its `position` then, so every device shows the same list; before
 * they choose an order, none has.
 */
export async function orderedSpacesOf(
    tx: BackendTransaction,
    access: BackendAccess,
    userId: string
): Promise<BackendSpace[]> {
    const ranks = new Map((await savedOrder(tx, userId)).map((id, index) => [id, index]));
    const rankOf = (space: BackendSpace) => ranks.get(space.id) ?? Number.MAX_SAFE_INTEGER;
    const spaces = (await access.spacesOf(tx, userId)).sort(
        (a, b) => rankOf(a) - rankOf(b) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)
    );
    if (ranks.size === 0) return spaces;

    return spaces.map((space, position) => (space.personal ? space : { ...space, position }));
}

/** Puts a Space the user has just made at the end of their order, when they have one. */
export async function placeNewSpace(
    tx: BackendTransaction,
    access: BackendAccess,
    userId: string,
    spaceId: string
): Promise<void> {
    if ((await savedOrder(tx, userId)).length === 0) return;
    const others = sharedIds(await orderedSpacesOf(tx, access, userId)).filter(id => id !== spaceId);
    await writeOrder(tx, userId, [...others, spaceId]);
}

/**
 * Saves the user's own order of the Spaces they reach. The Spaces that are not named keep their places, or follow the named ones when this is the first order, offered by a device
 * (`onlyIfUnset`). A named one the user does not reach is left out.
 */
export async function saveSpaceOrder(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    { spaceIds, onlyIfUnset }: BackendSpaceOrderInput
): Promise<BackendSpace[]> {
    if (actor.backendId !== backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    const spaces = await orderedSpacesOf(tx, access, actor.userId);
    if (onlyIfUnset && spaces.some(space => space.position !== undefined)) return spaces;

    const current = sharedIds(spaces);
    const first = onlyIfUnset ? current.filter(id => spaceIds.includes(id)) : [];
    await writeOrder(
        tx,
        actor.userId,
        placeInOrder(onlyIfUnset ? [...first, ...current.filter(id => !first.includes(id))] : current, spaceIds)
    );

    return orderedSpacesOf(tx, access, actor.userId);
}
