import { databaseNumber, queryOne } from '../database';
import { BackendError } from '../errors';
import { assertTeamAdminPrincipal } from './credentials';
import { readSpace, resolveSpaceFor } from './spaces';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';

export const MAX_SPACE_ICON_BYTES = 512 * 1024;
const SPACE_ICON_MEDIA_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/svg+xml',
    'image/x-icon',
    'image/vnd.microsoft.icon',
]);

export function normalizeIconMediaType(value: string | null | undefined): string {
    const type = (value ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!SPACE_ICON_MEDIA_TYPES.has(type)) throw new BackendError('invalid', 'Unsupported icon format');
    return type === 'image/vnd.microsoft.icon' ? 'image/x-icon' : type;
}

export async function readSpaceIcon(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    spaceId: string
): Promise<{ bytes: Uint8Array; mediaType: string; updatedAt: number } | null> {
    await resolveSpaceFor(tx, access, backendId, actor, spaceId);
    const row = await queryOne<{ icon: string; updatedAt: number | bigint }>(
        tx,
        'SELECT icon, "updatedAt" FROM space_icons WHERE "spaceId"=$1',
        [spaceId]
    );
    if (!row) return null;
    const match = /^data:([^;]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(row.icon);
    if (!match) return null;
    return {
        mediaType: normalizeIconMediaType(match[1]),
        bytes: Buffer.from(match[2]!, 'base64'),
        updatedAt: databaseNumber(row.updatedAt),
    };
}

export async function writeSpaceIcon(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    spaceId: string,
    input: { bytes: Uint8Array; mediaType: string | null | undefined }
): Promise<{ iconUpdatedAt: number }> {
    const space = await readSpace(tx, access, backendId, actor, spaceId);
    await assertTeamAdminPrincipal(tx, access, backendId, actor, space.teamId);
    const isPersonal = Boolean(await queryOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]));
    if (isPersonal) throw new BackendError('conflict', 'Personal Space uses the home icon');
    if (input.bytes.length === 0) throw new BackendError('invalid', 'Space icon cannot be empty');
    if (input.bytes.length > MAX_SPACE_ICON_BYTES) throw new BackendError('too_large');
    const mediaType = normalizeIconMediaType(input.mediaType);
    const dataUrl = `data:${mediaType};base64,${Buffer.from(input.bytes).toString('base64')}`;
    const updatedAt = Date.now();
    await tx.execute(
        'INSERT INTO space_icons ("spaceId", icon, "updatedAt") VALUES ($1,$2,$3) ON CONFLICT("spaceId") DO UPDATE SET icon=excluded.icon, "updatedAt"=excluded."updatedAt"',
        [spaceId, dataUrl, updatedAt]
    );
    return { iconUpdatedAt: updatedAt };
}

export async function deleteSpaceIcon(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    spaceId: string
): Promise<void> {
    const space = await readSpace(tx, access, backendId, actor, spaceId);
    await assertTeamAdminPrincipal(tx, access, backendId, actor, space.teamId);
    const isPersonal = Boolean(await queryOne(tx, 'SELECT 1 FROM personal_spaces WHERE "spaceId"=$1', [spaceId]));
    if (isPersonal) throw new BackendError('conflict', 'Personal Space uses the home icon');
    await tx.execute('DELETE FROM space_icons WHERE "spaceId"=$1', [spaceId]);
}
