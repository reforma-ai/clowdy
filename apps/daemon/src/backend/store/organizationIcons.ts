import { databaseNumber, queryOne } from '../database';
import { BackendError } from '../errors';
import { assertOrganizationEditable, assertOrganizationVisible } from './organizations';
import { MAX_SPACE_ICON_BYTES, normalizeIconMediaType } from './spaceIcons';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendAccess } from '../access';
import type { BackendTransaction } from '../database';

export async function readOrganizationIcon(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<{ bytes: Uint8Array; mediaType: string; updatedAt: number } | null> {
    await assertOrganizationVisible(tx, access, backendId, actor, teamId);
    if (await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId])) return null;
    const row = await queryOne<{ icon: string; updatedAt: number | bigint }>(
        tx,
        'SELECT icon, "updatedAt" FROM organization_icons WHERE "teamId"=$1',
        [teamId]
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

export async function writeOrganizationIcon(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string,
    input: { bytes: Uint8Array; mediaType: string | null | undefined }
): Promise<{ iconUpdatedAt: number }> {
    await assertOrganizationEditable(tx, access, backendId, actor, teamId);
    if (input.bytes.length === 0) throw new BackendError('invalid', 'Organization icon cannot be empty');
    if (input.bytes.length > MAX_SPACE_ICON_BYTES) throw new BackendError('too_large');
    const mediaType = normalizeIconMediaType(input.mediaType);
    const dataUrl = `data:${mediaType};base64,${Buffer.from(input.bytes).toString('base64')}`;
    const updatedAt = Date.now();
    await tx.execute(
        'INSERT INTO organization_icons ("teamId", icon, "updatedAt") VALUES ($1,$2,$3) ON CONFLICT("teamId") DO UPDATE SET icon=excluded.icon, "updatedAt"=excluded."updatedAt"',
        [teamId, dataUrl, updatedAt]
    );
    return { iconUpdatedAt: updatedAt };
}

export async function deleteOrganizationIcon(
    tx: BackendTransaction,
    access: BackendAccess,
    backendId: string,
    actor: BackendPrincipal,
    teamId: string
): Promise<void> {
    await assertOrganizationEditable(tx, access, backendId, actor, teamId);
    await tx.execute('DELETE FROM organization_icons WHERE "teamId"=$1', [teamId]);
}
