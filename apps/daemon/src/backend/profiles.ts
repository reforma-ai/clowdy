import { inflateSync } from 'node:zlib';

import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { explicitLocale } from './locale';
import { nameOf } from './names';
import { listOrganizationServiceUsers } from './store/serviceUsers';

import type {
    BackendBrowserProfile,
    BackendMembership,
    BackendPrincipal,
    BackendProfileAvatar,
    BackendProfileAvatarUpdate,
    BackendServiceUserKind,
    BackendUser,
} from '@clowdy/protocol';
import type { BackendTransaction, DatabaseBinding } from './database';
import type { BackendStore } from './store';

function upload(dataUrl: unknown): string {
    if (typeof dataUrl !== 'string' || dataUrl.length > 87_410) throw new BackendError('invalid');
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    if (!match) throw new BackendError('invalid');
    const bytes = Buffer.from(match[2]!, 'base64');
    if (bytes.length > 65_536 || bytes.toString('base64') !== match[2]) throw new BackendError('invalid');
    let width = 0;
    let height = 0;
    if (match[1] === 'png') {
        if (
            bytes.length < 45 ||
            bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
            bytes.readUInt32BE(8) !== 13 ||
            bytes.toString('ascii', 12, 16) !== 'IHDR' ||
            bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082'
        )
            throw new BackendError('invalid');
        width = bytes.readUInt32BE(16);
        height = bytes.readUInt32BE(20);
        if (!width || !height || width > 2048 || height > 2048) throw new BackendError('invalid');
        const depth = bytes[24]!;
        const color = bytes[25]!;
        const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[color];
        const depths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16];
        if (!channels || !depths.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28]! > 1)
            throw new BackendError('invalid');
        const chunks: Buffer[] = [];
        let palette = false;
        let endedData = false;
        for (let offset = 8; offset < bytes.length; ) {
            if (offset + 12 > bytes.length) throw new BackendError('invalid');
            const length = bytes.readUInt32BE(offset);
            if (offset + length + 12 > bytes.length) throw new BackendError('invalid');
            const type = bytes.toString('ascii', offset + 4, offset + 8);
            if (!/^[A-Za-z]{4}$/.test(type) || (type === 'IEND' && (length !== 0 || offset + 12 !== bytes.length)))
                throw new BackendError('invalid');
            let crc = 0xffffffff;
            for (const byte of bytes.subarray(offset + 4, offset + 8 + length)) {
                crc ^= byte;
                for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
            }
            if ((crc ^ 0xffffffff) >>> 0 !== bytes.readUInt32BE(offset + 8 + length)) throw new BackendError('invalid');
            if (type === 'IDAT') {
                if (endedData) throw new BackendError('invalid');
                chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
            } else {
                if (chunks.length) endedData = true;
                if (type === 'IHDR' && offset !== 8) throw new BackendError('invalid');
                if (type === 'PLTE') {
                    if (chunks.length || !length || length > 768 || length % 3) throw new BackendError('invalid');
                    palette = true;
                } else if (!['IHDR', 'IEND'].includes(type) && !(bytes[offset + 4]! & 32))
                    throw new BackendError('invalid');
            }
            offset += length + 12;
        }
        if (!chunks.length || (color === 3 && !palette)) throw new BackendError('invalid');
        const passes =
            bytes[28] === 0
                ? [[0, 0, 1, 1]]
                : [
                      [0, 0, 8, 8],
                      [4, 0, 8, 8],
                      [0, 4, 4, 8],
                      [2, 0, 4, 4],
                      [0, 2, 2, 4],
                      [1, 0, 2, 2],
                      [0, 1, 1, 2],
                  ];
        let decoded: Buffer;
        try {
            decoded = inflateSync(Buffer.concat(chunks), { maxOutputLength: 34_000_000 });
        } catch {
            throw new BackendError('invalid');
        }
        let rowOffset = 0;
        for (const [x, y, dx, dy] of passes as [number, number, number, number][]) {
            const passWidth = Math.max(0, Math.ceil((width - x) / dx));
            const passHeight = Math.max(0, Math.ceil((height - y) / dy));
            if (!passWidth || !passHeight) continue;
            const rowBytes = Math.ceil((passWidth * depth * channels) / 8);
            for (let row = 0; row < passHeight; row++) {
                if (rowOffset >= decoded.length || decoded[rowOffset]! > 4) throw new BackendError('invalid');
                rowOffset += rowBytes + 1;
            }
        }
        if (rowOffset !== decoded.length) throw new BackendError('invalid');
    } else {
        if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
            throw new BackendError('invalid');
        let scan = false;
        let quantization = false;
        for (let offset = 2; offset < bytes.length - 2; ) {
            if (bytes[offset++] !== 0xff) throw new BackendError('invalid');
            while (bytes[offset] === 0xff) offset++;
            const marker = bytes[offset++]!;
            if (offset + 2 > bytes.length) throw new BackendError('invalid');
            const length = bytes.readUInt16BE(offset);
            if (length < 2 || offset + length > bytes.length - 2) throw new BackendError('invalid');
            if (marker === 0xdb) quantization = true;
            if ([0xc0, 0xc1, 0xc2].includes(marker)) {
                if (length < 11 || width || bytes[offset + 2] !== 8) throw new BackendError('invalid');
                const components = bytes[offset + 7]!;
                if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) throw new BackendError('invalid');
                height = bytes.readUInt16BE(offset + 3);
                width = bytes.readUInt16BE(offset + 5);
            }
            offset += length;
            if (marker === 0xda) {
                if (!width || !quantization || length < 6) throw new BackendError('invalid');
                const start = offset;
                while (offset < bytes.length - 2) {
                    if (bytes[offset] !== 0xff) {
                        offset++;
                        continue;
                    }
                    const next = bytes[offset + 1]!;
                    if (next === 0 || (next >= 0xd0 && next <= 0xd7)) {
                        offset += 2;
                        continue;
                    }
                    break;
                }
                if (offset === start) throw new BackendError('invalid');
                scan = true;
            }
        }
        if (!scan) throw new BackendError('invalid');
    }
    if (width < 1 || height < 1 || width > 2048 || height > 2048) throw new BackendError('invalid');
    return dataUrl;
}

export class BackendProfiles {
    constructor(private readonly store: BackendStore) {}
    async avatar(tx: BackendTransaction, userId: string): Promise<BackendProfileAvatar> {
        const row = (await one(tx, 'SELECT avatar FROM user_profiles WHERE "userId"=$1', [userId])) as {
            avatar: string;
        } | null;
        const value = row ? (JSON.parse(row.avatar) as BackendProfileAvatarUpdate) : { kind: 'gaze' as const };
        if (value.kind === 'gravatar') {
            const email = (await one(tx, 'SELECT email FROM account_emails WHERE "userId"=$1', [userId])) as {
                email: string;
            } | null;
            return email
                ? {
                      kind: 'gravatar',
                      url: `https://gravatar.com/avatar/${digest(email.email.trim().toLowerCase())}?d=404`,
                  }
                : { kind: 'gaze' };
        }
        return value as BackendProfileAvatar;
    }
    async get(tx: BackendTransaction, userId: string): Promise<BackendBrowserProfile> {
        const profile = await this.identityUser(tx, userId);
        if (!profile) throw new BackendError('unauthorized');
        const locale = await this.store.preferredLocale(tx, userId);
        return { ...(profile as BackendBrowserProfile), ...(locale && { preferredLocale: locale }) };
    }
    /** Safe user summary for `/v1/identity`: returns `undefined` if no matching user row exists. */
    async identityUser(tx: BackendTransaction, userId: string): Promise<BackendUser | undefined> {
        const row = (await one(
            tx,
            `SELECT u.id, u.name, e.email, osu."serviceKind"
             FROM users u
             LEFT JOIN account_emails e ON e."userId"=u.id
             LEFT JOIN organization_service_users osu ON osu."userId"=u.id
             WHERE u.id=$1`,
            [userId]
        )) as (Omit<BackendBrowserProfile, 'avatar'> & { serviceKind: BackendServiceUserKind | null }) | null;
        if (!row) return undefined;
        return {
            id: row.id,
            name: row.name,
            email: row.email,
            avatar: await this.avatar(tx, userId),
            ...(row.serviceKind && { serviceKind: row.serviceKind }),
        };
    }
    /** The people and built-in service accounts of an Organization. For its administrators only: `memberships` refuses anyone else. */
    async members(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: string
    ): Promise<{ memberships: BackendMembership[]; users: BackendUser[]; serviceUsers: BackendUser[] }> {
        const memberships = await this.store.memberships(tx, actor, teamId);
        const [users, serviceUsers] = await Promise.all([
            Promise.all(
                (await this.store.users(tx, actor, teamId)).map(async user => ({
                    ...user,
                    ...(await this.identityUser(tx, user.id)),
                }))
            ),
            listOrganizationServiceUsers(tx, teamId),
        ]);
        return { memberships, users, serviceUsers };
    }
    async update(
        tx: BackendTransaction,
        userId: string,
        body: Record<string, unknown>
    ): Promise<BackendBrowserProfile> {
        const locale = explicitLocale(body.preferredLocale);
        const name = body.name === undefined ? undefined : nameOf(body.name as string);
        let avatar: BackendProfileAvatarUpdate | undefined;
        if (body.avatar !== undefined) {
            const value = body.avatar as Record<string, unknown>;
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BackendError('invalid');
            if (value.kind === 'upload' && Object.keys(value).every(key => ['kind', 'dataUrl'].includes(key)))
                avatar = { kind: 'upload', dataUrl: upload(value.dataUrl) };
            else if ((value.kind === 'gaze' || value.kind === 'gravatar') && Object.keys(value).length === 1)
                avatar = { kind: value.kind };
            else throw new BackendError('invalid');
            if (avatar.kind === 'gravatar' && !(await this.get(tx, userId)).email) throw new BackendError('invalid');
        }
        if (locale !== undefined)
            await tx.execute('UPDATE users SET preferred_locale=$1 WHERE id=$2', [locale, userId]);
        if (name !== undefined) await tx.execute('UPDATE users SET name=$1 WHERE id=$2', [name, userId]);
        if (avatar)
            await tx.execute(
                'INSERT INTO user_profiles VALUES ($1,$2) ON CONFLICT("userId") DO UPDATE SET avatar=excluded.avatar',
                [userId, JSON.stringify(avatar)]
            );
        return await this.get(tx, userId);
    }
}

async function one<Row = Record<string, unknown>>(
    tx: BackendTransaction,
    query: string,
    bindings: readonly DatabaseBinding[] = []
): Promise<Row | null> {
    const row = await tx.one<Row>(query, bindings);
    return row === null
        ? null
        : (Object.fromEntries(
              Object.entries(row as Record<string, unknown>).map(([key, value]) => [
                  key,
                  typeof value === 'bigint' ? databaseNumber(value) : value,
              ])
          ) as Row);
}
