import * as messages from '@clowdy/i18n/messages';
import {
    automationPushData,
    BACKEND_PUSH_APP_IDS,
    BACKEND_PUSH_KINDS,
    MAX_PUSH_SYNC_CHAT_IDS,
    MAX_PUSH_SYNC_CHUNK_IDS,
    MAX_PUSH_TITLE_LENGTH,
} from '@clowdy/protocol';
import { z } from 'zod';

import { queryAll, queryOne } from '../database';
import { headerLocale } from '../locale';
import { validateWebSubscription } from './web';

import type {
    BackendMachineId,
    BackendPushConfigResponse,
    BackendPushEvent,
    BackendPushRegistration,
    BackendWebPushRegistration,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { MailLocale } from '../locale';
import type { BackendStore } from '../store';
import type { PushProviders } from './config';
import type { PushPlatform } from './provider';

/** Phones of one account. The one that has not registered for the longest time makes room. */
const MAX_REGISTRATIONS = 10;
/** Pushes of one machine in a minute. More than that is a machine gone wrong, not news. */
const MAX_PUSHES = 30;
const WINDOW_MS = 60_000;
/** An SSH login waits about this long for its signature. */
const SSH_APPROVAL_TTL_SECONDS = 90;
/** How long a removal is sent again with a snapshot, for a phone that missed it. */
const REMOVED_KEPT_MS = 7 * 24 * 60 * 60_000;

const preferences = {
    locale: z.string().regex(/^[a-z0-9_-]{2,35}$/i),
    scope: z.enum(['chats', 'chats-and-threads', 'attention', 'none']),
    replies: z.boolean(),
    completionSound: z.boolean(),
    attentionSound: z.boolean(),
};

const registration = { ...preferences, appId: z.enum(BACKEND_PUSH_APP_IDS) };

export const webPushRegistrationSchema = z
    .strictObject({
        ...preferences,
        platform: z.literal('web'),
        endpoint: z.string().max(2048),
        p256dh: z.string().max(100),
        auth: z.string().max(30),
    })
    .refine(validateWebSubscription, 'Invalid Web Push subscription');

export const pushRegistrationSchema = z.discriminatedUnion('platform', [
    // Google promises no length: the bound is what an index of PostgreSQL holds with room to spare.
    z.strictObject({
        ...registration,
        platform: z.literal('android'),
        token: z.string().regex(/^[\w:.-]{16,1024}$/),
        drawsStatus: z.literal(true).optional(),
    }),
    // Neither does Apple, whose tokens have 32 bytes today.
    z.strictObject({
        ...registration,
        platform: z.literal('ios'),
        token: z
            .string()
            .regex(/^(?:[0-9a-f]{2}){32,256}$/i)
            .toLowerCase(),
    }),
]);

const idSchema = z.string().regex(/^[\w-]{1,200}$/);
const eventIdSchema = z.string().regex(/^[\w:-]{1,200}$/);
const removalSchema = z.object({
    chatIds: z.array(idSchema).max(MAX_PUSH_SYNC_CHUNK_IDS),
});
const syncSchema = z.object({
    snapshotId: idSchema,
    part: z.number().int().min(0).max(MAX_PUSH_SYNC_CHAT_IDS),
    complete: z.boolean(),
    keepChatIds: z.array(idSchema).max(MAX_PUSH_SYNC_CHUNK_IDS),
});

/** A machine is not trusted: what it sends reaches Google and Apple only through this. */
const eventSchema = z.object({
    projectId: idSchema,
    chatId: idSchema,
    kind: z.enum(BACKEND_PUSH_KINDS),
    thread: z.boolean(),
    title: z
        .string()
        .max(MAX_PUSH_TITLE_LENGTH)
        .transform(title => title.replace(/\p{Cc}+/gu, ' ').trim() || 'Chat'),
    spaceName: z
        .string()
        .max(MAX_PUSH_TITLE_LENGTH)
        .transform(name => name.replace(/\p{Cc}+/gu, ' ').trim() || undefined)
        .optional(),
    eventId: eventIdSchema.optional(),
});

interface PushRow {
    credentialId: string;
    platform: PushPlatform;
    appId: string;
    token: string;
    locale: MailLocale;
    scope: BackendPushRegistration['scope'];
    replies: number;
    completionSound: number;
    attentionSound: number;
    drawsStatus: number;
    updatedAt: number;
}

interface WebPushRow {
    sessionId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    locale: MailLocale;
    scope: BackendWebPushRegistration['scope'];
    replies: number;
    completionSound: number;
    attentionSound: number;
    updatedAt: number;
}

interface SyncSnapshot {
    id: string;
    nextPart: number;
    until: number;
    bytes: number;
    keep: Set<string>;
    timer: ReturnType<typeof setTimeout>;
}

/** Registrations whose session can still sign in. `$1` is the time now. */
const live = (join = '') => `FROM push_registrations r
    JOIN credential_lifecycle l ON l.id=r."credentialId"
    JOIN credentials c ON c.hash=l.hash
    JOIN users u ON u.id=l."userId" AND u."disabledAt" IS NULL
    ${join}
    WHERE (l."expiresAt" IS NULL OR l."expiresAt">$1)`;

const webLive = (join = '') => `FROM web_push_registrations r
    JOIN browser_sessions s ON s.id=r."sessionId"
    JOIN users u ON u.id=s."userId" AND u."disabledAt" IS NULL
    ${join}
    WHERE s."expiresAt">$1`;

/** The same with the machines of the account. */
const LIVE = live(`JOIN machines m ON m."ownerUserId"=l."userId" AND m."revokedAt" IS NULL`);
const WEB_LIVE = webLive(`JOIN machines m ON m."ownerUserId"=s."userId" AND m."revokedAt" IS NULL`);

/** A push about a run of an automation stands where the one about a chat does, and comes from this server. No machine may take it away. */
const RUN_PREFIX = 'atr_';
const isRun = (chatId: string) => chatId.startsWith(RUN_PREFIX);

const asksForAttention = ({ kind }: BackendPushEvent) =>
    kind === 'attention' || kind === 'failure' || kind === 'ssh-approval';

/** The choice the app makes for its own notifications (`notifyActivity.ts`). */
function wants({ scope, replies }: Pick<PushRow, 'scope' | 'replies'>, event: BackendPushEvent): boolean {
    if (scope === 'none' || (scope === 'chats' && event.thread)) return false;
    if (event.kind === 'reply' && !replies) return false;
    return scope !== 'attention' || asksForAttention(event);
}

const BODIES = {
    completion: messages.desktop_notification_status_finished,
    reply: messages.desktop_notification_status_replied,
    attention: messages.desktop_notification_status_attention,
    failure: messages.desktop_notification_status_failed,
    'ssh-approval': messages.desktop_notification_status_ssh_approval,
};

/** Phones registered for pushes, and what machines have to tell them. */
export class BackendPush {
    /** Called when a phone is gone, so its machines hear of it. */
    changed: () => void = () => undefined;
    private readonly used = new Map<string, { pushes: number; until: number }>();
    private readonly snapshots = new Map<string, SyncSnapshot>();
    private readonly preparations = new Map<string, Promise<unknown>>();

    /** PostgreSQL connections can be acquired out of order. Serialize preparation, never the provider wait. */
    private prepare<T>(machineId: string, work: () => Promise<T>): Promise<T> {
        const previous = this.preparations.get(machineId) ?? Promise.resolve();
        const result = previous.catch(() => undefined).then(work);
        this.preparations.set(machineId, result);
        void result
            .finally(() => {
                if (this.preparations.get(machineId) === result) this.preparations.delete(machineId);
            })
            .catch(() => undefined);
        return result;
    }

    constructor(
        private readonly store: BackendStore,
        private readonly providers: PushProviders = {}
    ) {}

    private get platforms(): PushPlatform[] {
        return (['android', 'ios'] as const).filter(platform => this.providers[platform]);
    }

    /** False when this server has no keys for the platform. It then keeps nothing of the phone. */
    async register(tx: BackendTransaction, credentialId: string, input: BackendPushRegistration): Promise<boolean> {
        if (!this.providers[input.platform]) {
            await this.unregister(tx, credentialId);
            return false;
        }
        const previous = await queryOne<{ appId: string; platform: string; drawsStatus: number }>(
            tx,
            'SELECT "appId",platform,"drawsStatus" FROM push_registrations WHERE "credentialId"=$1',
            [credentialId]
        );
        if (
            previous &&
            (previous.appId !== input.appId ||
                previous.platform !== input.platform ||
                input.drawsStatus !== true ||
                input.platform !== 'android')
        )
            await tx.execute('DELETE FROM push_deliveries WHERE "credentialId"=$1', [credentialId]);
        // The phone signed in to another account: its token follows.
        await tx.execute('DELETE FROM push_registrations WHERE token=$1 AND "credentialId"<>$2', [
            input.token,
            credentialId,
        ]);
        await tx.execute(
            `INSERT INTO push_registrations
                ("credentialId",platform,"appId",token,locale,scope,replies,"completionSound","attentionSound","updatedAt","drawsStatus")
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
                ON CONFLICT("credentialId") DO UPDATE SET
                    platform=excluded.platform,"appId"=excluded."appId",token=excluded.token,locale=excluded.locale,
                    scope=excluded.scope,replies=excluded.replies,"completionSound"=excluded."completionSound",
                    "attentionSound"=excluded."attentionSound","updatedAt"=excluded."updatedAt","drawsStatus"=excluded."drawsStatus"`,
            [
                credentialId,
                input.platform,
                input.appId,
                input.token,
                headerLocale(input.locale.replaceAll('_', '-')) ?? 'en',
                input.scope,
                Number(input.replies),
                Number(input.completionSound),
                Number(input.attentionSound),
                Date.now(),
                Number(input.platform === 'android' && input.drawsStatus === true),
            ]
        );
        const registered = await queryAll<{ credentialId: string }>(
            tx,
            `SELECT r."credentialId" FROM push_registrations r JOIN credential_lifecycle l ON l.id=r."credentialId"
                WHERE l."userId"=(SELECT "userId" FROM credential_lifecycle WHERE id=$1) AND r."credentialId"<>$1
                ORDER BY r."updatedAt" DESC, r."credentialId"`,
            [credentialId]
        );
        for (const { credentialId: oldest } of registered.slice(MAX_REGISTRATIONS - 1))
            await this.unregister(tx, oldest);
        return true;
    }

    async unregister(tx: BackendTransaction, credentialId: string): Promise<void> {
        await tx.execute('DELETE FROM push_registrations WHERE "credentialId"=$1', [credentialId]);
    }

    webConfig(): BackendPushConfigResponse['web'] {
        const provider = this.providers.web;
        return provider ? { active: true, vapidPublicKey: provider.vapidPublicKey } : { active: false };
    }

    async registerWeb(tx: BackendTransaction, sessionId: string, input: BackendWebPushRegistration): Promise<boolean> {
        if (!this.providers.web) {
            await this.unregisterWeb(tx, sessionId);
            return false;
        }
        await tx.execute('DELETE FROM web_push_registrations WHERE endpoint=$1 AND "sessionId"<>$2', [
            input.endpoint,
            sessionId,
        ]);
        await tx.execute(
            `INSERT INTO web_push_registrations
                ("sessionId",endpoint,p256dh,auth,locale,scope,replies,"completionSound","attentionSound","updatedAt")
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT("sessionId") DO UPDATE SET endpoint=excluded.endpoint,p256dh=excluded.p256dh,
                auth=excluded.auth,locale=excluded.locale,scope=excluded.scope,replies=excluded.replies,
                "completionSound"=excluded."completionSound","attentionSound"=excluded."attentionSound",
                "updatedAt"=CASE WHEN web_push_registrations."updatedAt">=excluded."updatedAt"
                    THEN web_push_registrations."updatedAt"+1 ELSE excluded."updatedAt" END`,
            [
                sessionId,
                input.endpoint,
                input.p256dh,
                input.auth,
                headerLocale(input.locale.replaceAll('_', '-')) ?? 'en',
                input.scope,
                Number(input.replies),
                Number(input.completionSound),
                Number(input.attentionSound),
                Date.now(),
            ]
        );
        const registered = await queryAll<{ sessionId: string }>(
            tx,
            `SELECT r."sessionId" FROM web_push_registrations r JOIN browser_sessions s ON s.id=r."sessionId"
             WHERE s."userId"=(SELECT "userId" FROM browser_sessions WHERE id=$1) AND r."sessionId"<>$1
             ORDER BY r."updatedAt" DESC,r."sessionId"`,
            [sessionId]
        );
        for (const { sessionId: oldest } of registered.slice(MAX_REGISTRATIONS - 1))
            await this.unregisterWeb(tx, oldest);
        return true;
    }

    async unregisterWeb(tx: BackendTransaction, sessionId: string): Promise<void> {
        await tx.execute('DELETE FROM web_push_registrations WHERE "sessionId"=$1', [sessionId]);
    }

    /** The machines whose owner has a phone that wants pushes. */
    async activeMachines(userId?: string): Promise<Set<string>> {
        const { platforms } = this;
        if (!platforms.length && !this.providers.web) return new Set();
        return this.store.db.read(async tx => {
            const rows = platforms.length
                ? await queryAll<{ id: string; platform: PushPlatform }>(
                      tx,
                      `SELECT DISTINCT m.id, r.platform ${LIVE} AND r.scope<>'none' ${userId ? 'AND l."userId"=$2' : ''}`,
                      userId ? [Date.now(), userId] : [Date.now()]
                  )
                : [];
            const webRows = this.providers.web
                ? await queryAll<{ id: string }>(
                      tx,
                      `SELECT DISTINCT m.id ${WEB_LIVE} AND r.scope<>'none' ${userId ? 'AND s."userId"=$2' : ''}`,
                      userId ? [Date.now(), userId] : [Date.now()]
                  )
                : [];
            return new Set(
                [...rows.filter(({ platform }) => platforms.includes(platform)), ...webRows].map(({ id }) => id)
            );
        });
    }

    /** Sessions that ran out are not deleted themselves, so their phones are forgotten here, and so are removals that every snapshot would send again. */
    async forgetExpired(now = Date.now()): Promise<void> {
        if (!this.platforms.length && !this.providers.web) return;
        await this.store.db.write(async tx => {
            await tx.execute(
                'DELETE FROM web_push_registrations WHERE "sessionId" IN (SELECT id FROM browser_sessions WHERE "expiresAt"<=$1)',
                [now]
            );
            await tx.execute(
                'DELETE FROM push_registrations WHERE "credentialId" IN (SELECT id FROM credential_lifecycle WHERE "expiresAt"<=$1)',
                [now]
            );
            await tx.execute('DELETE FROM push_deliveries WHERE active=0 AND "updatedAt"<$1', [now - REMOVED_KEPT_MS]);
        });
    }

    /** Sends a machine's event to the phones of its owner. Never throws, and drops what is not valid or too much. */
    async deliver(machineId: BackendMachineId, input: unknown): Promise<void> {
        const event = eventSchema.safeParse(input);
        if (!event.success || !this.take(machineId)) return;
        try {
            await this.send(machineId, event.data);
        } catch (error) {
            console.warn('A push was not delivered:', error instanceof Error ? error.name : 'unknown');
        }
    }

    /** Tells one person about a run, on every phone and browser of theirs. The run may work on somebody else's machine. Never throws. */
    async sendRun(
        userId: string,
        run: { id: string; spaceId: string; machineId: string },
        { kind, title, spaceName }: { kind: 'attention' | 'failure'; title: string; spaceName: string }
    ): Promise<void> {
        if (!this.take(`person:${userId}`)) return;
        const names = eventSchema.pick({ title: true, spaceName: true }).safeParse({
            title: title.slice(0, MAX_PUSH_TITLE_LENGTH),
            spaceName: spaceName.slice(0, MAX_PUSH_TITLE_LENGTH),
        });
        try {
            const { machineId, ...data } = automationPushData(run);
            await this.send(machineId, { ...data, kind, thread: false, title: 'Automation', ...names.data }, userId);
        } catch (error) {
            console.warn('A push was not delivered:', error instanceof Error ? error.name : 'unknown');
        }
    }

    /** Takes the push about a run away from the phones of one person, where the system allows that. Never throws. */
    async removeRun(userId: string, { id, machineId }: { id: string; machineId: string }): Promise<void> {
        try {
            await this.removeMatching(machineId, chatId => chatId === id, false, userId);
        } catch (error) {
            console.warn('A push removal was not delivered:', error instanceof Error ? error.name : 'unknown');
        }
    }

    close(): void {
        for (const snapshot of this.snapshots.values()) clearTimeout(snapshot.timer);
        this.snapshots.clear();
        for (const platform of this.platforms) this.providers[platform]?.close?.();
    }

    disconnected(machineId: string): void {
        clearTimeout(this.snapshots.get(machineId)?.timer);
        this.snapshots.delete(machineId);
    }

    /** Independent of the real-push budget. Only a phone previously sent a versioned push is addressed. */
    async remove(machineId: BackendMachineId, input: unknown): Promise<void> {
        const event = removalSchema.safeParse(input);
        if (!event.success) return;
        try {
            const ids = new Set(event.data.chatIds);
            await this.removeMatching(machineId, id => ids.has(id) && !isRun(id));
        } catch (error) {
            console.warn('A push removal was not delivered:', error instanceof Error ? error.name : 'unknown');
        }
    }

    /** Reconcile a complete snapshot only, so a restart also clears deleted or already-read chats. */
    async sync(machineId: BackendMachineId, input: unknown): Promise<void> {
        const event = syncSchema.safeParse(input);
        if (!event.success) return;
        const { snapshotId, part, complete, keepChatIds } = event.data;
        const now = Date.now();
        for (const [id, snapshot] of this.snapshots) if (snapshot.until <= now) this.disconnected(id);
        if (part === 0) {
            this.disconnected(machineId);
            const timer = setTimeout(() => this.disconnected(machineId), 60_000);
            timer.unref();
            this.snapshots.set(machineId, {
                id: snapshotId,
                nextPart: 0,
                until: now + 60_000,
                bytes: 0,
                keep: new Set(),
                timer,
            });
        }
        const snapshot = this.snapshots.get(machineId);
        if (!snapshot || snapshot.id !== snapshotId) return;
        if (snapshot.nextPart !== part) {
            this.disconnected(machineId);
            return;
        }
        snapshot.nextPart++;
        for (const id of keepChatIds) {
            snapshot.bytes += id.length;
            snapshot.keep.add(id);
        }
        if (snapshot.keep.size > MAX_PUSH_SYNC_CHAT_IDS || snapshot.bytes > 8 * 1024 * 1024) {
            this.disconnected(machineId);
            return;
        }
        if (!complete) return;
        this.disconnected(machineId);
        try {
            await this.removeMatching(machineId, id => !snapshot.keep.has(id) && !isRun(id), true);
        } catch (error) {
            console.warn('A push snapshot was not reconciled:', error instanceof Error ? error.name : 'unknown');
        }
    }

    private async removeMatching(
        machineId: string,
        remove: (chatId: string) => boolean,
        snapshot = false,
        /** Removes what was sent to this person, whoever owns the machine. */
        userId?: string
    ): Promise<void> {
        if (!this.providers.android?.remove) return;
        const { batches, revision } = await this.prepare(machineId, () =>
            this.store.db.write(async tx => {
                const revision = await this.nextRevision(tx, machineId);
                const rows = await queryAll<PushRow & { chatId: string; revision: number }>(
                    tx,
                    `SELECT r.*, d."chatId", d.revision FROM push_deliveries d
                 JOIN push_registrations r ON r."credentialId"=d."credentialId"
                 JOIN credential_lifecycle l ON l.id=r."credentialId"
                 JOIN credentials c ON c.hash=l.hash
                 JOIN users u ON u.id=l."userId" AND u."disabledAt" IS NULL
                 ${userId === undefined ? 'JOIN machines m ON m.id=d."machineId" AND m."ownerUserId"=l."userId" AND m."revokedAt" IS NULL' : ''}
                 WHERE d."machineId"=$1 AND ($4=1 OR d.active=1) AND d.revision<=$2 AND r.platform='android' AND r."drawsStatus"=1
                 AND (l."expiresAt" IS NULL OR l."expiresAt">$3) ${userId === undefined ? '' : 'AND l."userId"=$5'}`,
                    [machineId, revision, Date.now(), Number(snapshot), ...(userId === undefined ? [] : [userId])]
                );
                const grouped = new Map<string, { target: PushRow; chatIds: string[] }>();
                for (const row of rows) {
                    if (!remove(row.chatId)) continue;
                    // Reserve the higher revision before any network wait. A late show cannot resurrect it.
                    await tx.execute(
                        'UPDATE push_deliveries SET revision=$1,"updatedAt"=CASE WHEN active=1 THEN $2 ELSE "updatedAt" END WHERE "credentialId"=$3 AND "machineId"=$4 AND "chatId"=$5 AND revision<=$1',
                        [revision, Date.now(), row.credentialId, machineId, row.chatId]
                    );
                    const batch = grouped.get(row.credentialId) ?? { target: row, chatIds: [] };
                    batch.chatIds.push(row.chatId);
                    grouped.set(row.credentialId, batch);
                }
                return { batches: [...grouped.values()], revision };
            })
        );
        await Promise.all(
            batches.map(async ({ target, chatIds }) => {
                const result = await this.providers.android!.remove!(target, { chatIds, revision, machineId });
                if (result === 'sent')
                    await this.store.db.write(async tx => {
                        for (const chatId of chatIds)
                            await tx.execute(
                                'UPDATE push_deliveries SET active=0 WHERE "credentialId"=$1 AND "machineId"=$2 AND "chatId"=$3 AND revision=$4',
                                [target.credentialId, machineId, chatId, revision]
                            );
                    });
                else if (result === 'gone') await this.forgetGone(target);
            })
        );
    }

    private async nextRevision(tx: BackendTransaction, machineId: string): Promise<number> {
        const row = await queryOne<{ revision: number }>(
            tx,
            `INSERT INTO push_sync_state ("machineId",revision) VALUES ($1,$2)
             ON CONFLICT("machineId") DO UPDATE SET revision=CASE
                WHEN push_sync_state.revision >= excluded.revision THEN push_sync_state.revision+1
                ELSE excluded.revision END RETURNING revision`,
            [machineId, Date.now()]
        );
        return row!.revision;
    }

    private async forgetGone({ credentialId, token, updatedAt }: PushRow): Promise<void> {
        await this.store.db.write(tx =>
            tx.execute('DELETE FROM push_registrations WHERE "credentialId"=$1 AND token=$2 AND "updatedAt"=$3', [
                credentialId,
                token,
                updatedAt,
            ])
        );
        this.changed();
    }

    /** To the owner of the machine, or to `userId`. */
    private async send(machineId: BackendMachineId, event: BackendPushEvent, userId?: string): Promise<void> {
        if (!this.platforms.length && !this.providers.web) return;
        if (event.kind === 'ssh-approval') return this.wakeForSsh(machineId, event);
        const { projectId, chatId, kind, title, spaceName, eventId } = event;
        // Preparation is the first database operation, keeping socket order even while providers wait.
        const { rows, webRows, revision } = await this.prepare(machineId, () =>
            this.store.db.write(async tx => {
                const revision = await this.nextRevision(tx, machineId);
                const candidates = await queryAll<PushRow>(
                    tx,
                    userId === undefined ? `SELECT r.* ${LIVE} AND m.id=$2` : `SELECT r.* ${live()} AND l."userId"=$2`,
                    [Date.now(), userId ?? machineId]
                );
                const prepared: PushRow[] = [];
                for (const row of candidates) {
                    if (!wants(row, event)) continue;
                    if (row.platform === 'android' && row.drawsStatus === 1) {
                        const saved = await tx.execute(
                            `INSERT INTO push_deliveries ("credentialId","machineId","chatId",revision,active,"updatedAt")
                         VALUES ($1,$2,$3,$4,1,$5)
                         ON CONFLICT("credentialId","machineId","chatId") DO UPDATE SET
                            revision=excluded.revision,active=1,"updatedAt"=excluded."updatedAt"
                         WHERE push_deliveries.revision<excluded.revision`,
                            [row.credentialId, machineId, chatId, revision, Date.now()]
                        );
                        if (!saved) continue;
                    }
                    prepared.push(row);
                }
                const webRows = this.providers.web
                    ? await queryAll<WebPushRow>(
                          tx,
                          userId === undefined
                              ? `SELECT r.* ${WEB_LIVE} AND m.id=$2`
                              : `SELECT r.* ${webLive()} AND s."userId"=$2`,
                          [Date.now(), userId ?? machineId]
                      )
                    : [];
                return { rows: prepared, webRows: webRows.filter(row => wants(row, event)), revision };
            })
        );
        const gone: PushRow[] = [];
        await Promise.all(
            rows.map(async row => {
                const result = await this.providers[row.platform]?.send(row, {
                    title,
                    body: BODIES[kind]({}, { locale: row.locale }),
                    data: { projectId, chatId, machineId },
                    sound: (asksForAttention(event) ? row.attentionSound : row.completionSound) === 1,
                    kind,
                    ...(spaceName && { spaceName }),
                    ...(row.platform === 'android' && row.drawsStatus === 1 && { revision }),
                    ...(eventId && { eventId }),
                });
                if (result === 'gone') gone.push(row);
            })
        );
        const webGone: WebPushRow[] = [];
        await Promise.all(
            webRows.map(async row => {
                const result = await this.providers.web?.send(row, {
                    title,
                    body: BODIES[kind]({}, { locale: row.locale }),
                    data: { projectId, chatId, machineId },
                    sound: (asksForAttention(event) ? row.attentionSound : row.completionSound) === 1,
                    kind,
                    ...(spaceName && { spaceName }),
                    ...(eventId && { eventId }),
                });
                if (result === 'gone') webGone.push(row);
            })
        );
        await this.forgetAllGone(gone, webGone);
    }

    /**
     * Wakes the owner's phones to sign with an SSH key. Sharing keys is switched on at the phone itself, so the choices for chat notifications do not count. It is about no
     * chat: nothing is kept in `push_deliveries`, where the next snapshot of unread chats would take it away.
     */
    private async wakeForSsh(
        machineId: BackendMachineId,
        { projectId, chatId, kind, title, eventId }: BackendPushEvent
    ): Promise<void> {
        const rows = await this.store.db.read(tx =>
            queryAll<PushRow>(tx, `SELECT r.* ${LIVE} AND m.id=$2`, [Date.now(), machineId])
        );
        const gone: PushRow[] = [];
        await Promise.all(
            rows.map(async row => {
                const result = await this.providers[row.platform]?.send(row, {
                    title,
                    body: BODIES[kind]({}, { locale: row.locale }),
                    data: { projectId, chatId, machineId },
                    sound: true,
                    kind,
                    ttlSeconds: SSH_APPROVAL_TTL_SECONDS,
                    ...(eventId && { eventId }),
                });
                if (result === 'gone') gone.push(row);
            })
        );
        await this.forgetAllGone(gone);
    }

    private async forgetAllGone(gone: PushRow[], webGone: WebPushRow[] = []): Promise<void> {
        if (!gone.length && !webGone.length) return;
        await this.store.db.write(async tx => {
            for (const { sessionId, endpoint, updatedAt } of webGone)
                await tx.execute(
                    'DELETE FROM web_push_registrations WHERE "sessionId"=$1 AND endpoint=$2 AND "updatedAt"=$3',
                    [sessionId, endpoint, updatedAt]
                );
            // A phone that registered again while the push was on its way keeps its new row.
            for (const { credentialId, token, updatedAt } of gone)
                await tx.execute(
                    'DELETE FROM push_registrations WHERE "credentialId"=$1 AND token=$2 AND "updatedAt"=$3',
                    [credentialId, token, updatedAt]
                );
        });
        this.changed();
    }

    private take(machineId: string): boolean {
        const now = Date.now();
        const current = this.used.get(machineId);
        if (current && current.until > now) return ++current.pushes <= MAX_PUSHES;
        for (const [id, { until }] of this.used) if (until <= now) this.used.delete(id);
        this.used.set(machineId, { pushes: 1, until: now + WINDOW_MS });
        return true;
    }
}
