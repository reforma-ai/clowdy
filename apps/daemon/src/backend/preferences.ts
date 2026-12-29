import { PREFERENCE_LIMITS } from '@clowdy/protocol';

import { databaseNumber } from './database';
import { BackendError } from './errors';

import type { BackendPreferences, BackendPreferencesChange, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from './database';

const SCOPE = 'preferences';

/** Preferences are the person's own: a machine that acts for them has no say in them and does not see them. */
function userOf(backendId: string, actor: BackendPrincipal): string {
    if (actor.backendId !== backendId || actor.kind !== 'client') throw new BackendError('forbidden');
    return actor.userId;
}

async function saved(tx: BackendTransaction, userId: string): Promise<BackendPreferences> {
    const row = await tx.one<{ value: string; revision: number }>(
        'SELECT value, revision FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2',
        [SCOPE, userId]
    );
    return row
        ? { values: JSON.parse(row.value) as BackendPreferences['values'], revision: databaseNumber(row.revision) }
        : { values: {}, revision: 0 };
}

export async function readPreferences(
    tx: BackendTransaction,
    backendId: string,
    actor: BackendPrincipal
): Promise<BackendPreferences> {
    return saved(tx, userOf(backendId, actor));
}

/** Takes the named preferences and keeps the others. A write that changes nothing does not count as a change. */
export async function changePreferences(
    tx: BackendTransaction,
    backendId: string,
    actor: BackendPrincipal,
    { values, onlyIfUnset }: BackendPreferencesChange
): Promise<BackendPreferences> {
    const userId = userOf(backendId, actor);
    const current = await saved(tx, userId);
    const next = onlyIfUnset ? { ...values, ...current.values } : { ...current.values, ...values };
    const text = JSON.stringify(next);
    if (Object.keys(next).length > PREFERENCE_LIMITS.names || Buffer.byteLength(text) > PREFERENCE_LIMITS.bytes)
        throw new BackendError('invalid', 'There is no room for more preferences');
    if (Object.keys(values).every(name => Bun.deepEquals(next[name], current.values[name]))) return current;

    const revision = current.revision + 1;
    await tx.execute(
        `INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,$4)
         ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value, revision=excluded.revision`,
        [SCOPE, userId, text, revision]
    );
    return { values: next, revision };
}
