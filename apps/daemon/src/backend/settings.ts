import { backendSettingsSchema } from '@clowdy/protocol';

import { BackendError } from './store';

import type {
    BackendPrincipal,
    BackendResolvedSettings,
    BackendSettings,
    BackendSettingsDocument,
    BackendSettingsScope,
} from '@clowdy/protocol';
import type { BackendStore } from './store';

/** Shared choices only; local paths, credentials and provider state never enter this table. */
export class BackendSettingsService {
    constructor(private readonly store: BackendStore) {}
    private subject(actor: BackendPrincipal, scope: BackendSettingsScope, id?: string, write = false): string {
        if (scope === 'user') {
            if (actor.backendId !== this.store.backendId || actor.kind !== 'client')
                throw new BackendError('forbidden');
            return actor.userId;
        }
        if (!id) throw new BackendError('invalid');
        const teamId = scope === 'space' ? this.store.spaceFor(actor, id).space.teamId : id;
        this.store.assertTeam(actor, teamId);
        if (
            write &&
            (actor.kind !== 'client' ||
                !this.store.db
                    .query("SELECT 1 FROM memberships WHERE teamId=? AND userId=? AND role='admin'")
                    .get(teamId, actor.userId))
        )
            throw new BackendError('forbidden');
        return id;
    }
    private read(scope: BackendSettingsScope, id: string): BackendSettingsDocument {
        const row = this.store.db
            .query('SELECT value, revision FROM scoped_settings WHERE scope=? AND subjectId=?')
            .get(scope, id) as { value: string; revision: number } | null;
        return row
            ? { values: backendSettingsSchema.parse(JSON.parse(row.value)), revision: row.revision }
            : { values: {}, revision: 0 };
    }
    get(actor: BackendPrincipal, scope: BackendSettingsScope, id?: string): BackendSettingsDocument {
        return this.read(scope, this.subject(actor, scope, id));
    }
    /** Full replacement, guarded against stale writes; an omitted key clears its override. */
    put(
        actor: BackendPrincipal,
        scope: BackendSettingsScope,
        id: string | undefined,
        body: Record<string, unknown>
    ): BackendSettingsDocument {
        return this.store.db
            .transaction(() => {
                const subject = this.subject(actor, scope, id, true);
                if (Object.keys(body).some(key => key !== 'values' && key !== 'revision'))
                    throw new BackendError('invalid');
                const parsed = backendSettingsSchema.safeParse(body.values);
                if (!parsed.success || !Number.isSafeInteger(body.revision) || (body.revision as number) < 0)
                    throw new BackendError('invalid');
                const current = this.read(scope, subject);
                if (body.revision !== current.revision) throw new BackendError('conflict');
                const next = { values: parsed.data, revision: current.revision + 1 };
                this.store.db.run(
                    'INSERT INTO scoped_settings VALUES (?,?,?,?) ON CONFLICT(scope,subjectId) DO UPDATE SET value=excluded.value, revision=excluded.revision',
                    [scope, subject, JSON.stringify(next.values), next.revision]
                );
                return next;
            })
            .immediate();
    }
    resolved(actor: BackendPrincipal, spaceId: string): BackendResolvedSettings {
        return this.store.db.transaction(() => {
            const { space, machine } = this.store.spaceFor(actor, spaceId);
            const userId = actor.kind === 'client' ? actor.userId : machine!.ownerUserId;
            const user = this.read('user', userId);
            const team = this.read('team', space.teamId);
            const overrides = this.read('space', spaceId);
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
                actor.kind === 'client' &&
                !!this.store.db
                    .query("SELECT 1 FROM memberships WHERE teamId=? AND userId=? AND role='admin'")
                    .get(space.teamId, actor.userId);
            return { values, sources, user, team, space: overrides, canEditPolicy };
        })();
    }
}
