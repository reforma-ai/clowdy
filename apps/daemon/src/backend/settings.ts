import { backendSettingsSchema } from '@clowdy/protocol';

import { databaseNumber } from './database';
import { BackendError } from './errors';
import { rolesOfOrganization } from './organizationRoles';

import type {
    BackendPrincipal,
    BackendResolvedSettings,
    BackendSettings,
    BackendSettingsDocument,
    BackendSettingsScope,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendStore } from './store';

/** Shared choices only; local paths, credentials and provider state never enter this table. */
export class BackendSettingsService {
    constructor(private readonly store: BackendStore) {}
    private async subject(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        scope: BackendSettingsScope,
        id?: string,
        write = false
    ): Promise<string> {
        if (scope === 'user') {
            if (actor.backendId !== this.store.backendId || actor.kind !== 'client')
                throw new BackendError('forbidden');
            return actor.userId;
        }
        if (!id) throw new BackendError('invalid');
        const teamId = scope === 'space' ? (await this.store.spaceFor(tx, actor, id)).space.teamId : id;
        await this.store.assertTeam(tx, actor, teamId);
        if (write && (actor.kind !== 'client' || !(await this.store.access.isAdmin(tx, teamId, actor.userId))))
            throw new BackendError('forbidden');
        return id;
    }
    private async read(
        tx: BackendTransaction,
        scope: BackendSettingsScope,
        id: string
    ): Promise<BackendSettingsDocument> {
        const row = (await tx.one('SELECT value, revision FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2', [
            scope,
            id,
        ])) as { value: string; revision: number } | null;
        return row
            ? { values: backendSettingsSchema.parse(JSON.parse(row.value)), revision: databaseNumber(row.revision) }
            : { values: {}, revision: 0 };
    }
    async get(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        scope: BackendSettingsScope,
        id?: string
    ): Promise<BackendSettingsDocument> {
        return this.read(tx, scope, await this.subject(tx, actor, scope, id));
    }
    /** Full replacement, guarded against stale writes; an omitted key clears its override. */
    async put(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        scope: BackendSettingsScope,
        id: string | undefined,
        body: Record<string, unknown>
    ): Promise<BackendSettingsDocument> {
        const subject = await this.subject(tx, actor, scope, id, true);
        if (scope === 'space') await this.store.assertSpaceExists(tx, subject);
        if (Object.keys(body).some(key => key !== 'values' && key !== 'revision')) throw new BackendError('invalid');
        const parsed = backendSettingsSchema.safeParse(body.values);
        if (!parsed.success || !Number.isSafeInteger(body.revision) || (body.revision as number) < 0)
            throw new BackendError('invalid');
        const current = await this.read(tx, scope, subject);
        if (body.revision !== current.revision) throw new BackendError('conflict');
        const next = { values: parsed.data, revision: databaseNumber(BigInt(current.revision) + 1n) };
        await tx.execute(
            'INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,$4) ON CONFLICT(scope,"subjectId") DO UPDATE SET value=excluded.value, revision=excluded.revision',
            [scope, subject, JSON.stringify(next.values), next.revision]
        );
        return next;
    }
    async resolved(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendResolvedSettings> {
        const { space, machine } = await this.store.spaceFor(tx, actor, spaceId);
        const userId = actor.kind === 'client' ? actor.userId : machine!.ownerUserId;
        const user = await this.read(tx, 'user', userId);
        const team = await this.read(tx, 'team', space.teamId);
        const overrides = await this.read(tx, 'space', spaceId);
        const values: BackendSettings = {
            branchPrefix: 'clowdy',
            pullRequestAttribution: true,
            delegation: {},
            archiveRetention: 30,
        };
        const sources: BackendResolvedSettings['sources'] = {
            branchPrefix: 'default',
            pullRequestAttribution: 'default',
            delegation: 'default',
            archiveRetention: 'default',
        };
        for (const [scope, document] of [
            ['user', user],
            ['space', overrides],
            ['team', team],
        ] as const) {
            Object.assign(values, document.values);
            for (const key of Object.keys(document.values)) sources[key as keyof typeof sources] = scope;
        }
        const canEditPolicy =
            actor.kind === 'client' && (await this.store.access.isAdmin(tx, space.teamId, actor.userId));
        const roles = await rolesOfOrganization(tx, space.teamId);
        return { values, sources, user, team, space: overrides, canEditPolicy, roles };
    }
}
