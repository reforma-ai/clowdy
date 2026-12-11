import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    rmSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
    BACKEND_CHAT_UPLOAD_TTL_MS,
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS_BYTES_PER_MESSAGE,
    MAX_ATTACHMENTS_PER_MESSAGE,
} from '@clowdy/protocol';

import { mediaTypeOf, safeFileName } from '../attachments/names';
import { BackendError } from './store';
import { assertChatLifecycleMutable } from './worktreeRemovals';

import type { BackendChatUpload, BackendChatUploadRef, BackendPrincipal } from '@clowdy/protocol';
import type { BackendChats } from './chats';
import type { BackendMachines } from './machines';
import type { BackendStore } from './store';

interface UploadRow extends BackendChatUploadRef {
    spaceId: string;
    chatId: string;
    machineId: string;
    userId: string;
    state: 'writing' | 'ready' | 'claimed';
    requestSeq: number | null;
    createdAt: number;
    expiresAt: number;
}
const idOf = (value: unknown): value is string => typeof value === 'string' && /^upl_[0-9a-f-]{36}$/.test(value);
const publicUpload = (row: UploadRow): BackendChatUpload => ({
    id: row.id,
    name: row.name,
    mediaType: row.mediaType,
    size: row.size,
    sha256: row.sha256,
    expiresAt: row.expiresAt,
});
const refOf = (row: BackendChatUploadRef): BackendChatUploadRef => ({
    id: row.id,
    name: row.name,
    mediaType: row.mediaType,
    size: row.size,
    sha256: row.sha256,
});
const UPLOAD_DEADLINE_MS = 60_000;
const MAX_GLOBAL_BYTES = 512 * 1024 * 1024;

/** Temporary binary storage, not a general file API. Durable commands carry opaque, one-request references only. */
export class BackendChatUploads {
    readonly root: string;
    private timer: ReturnType<typeof setInterval>;
    private writes = new Map<AbortController, Promise<void>>();
    private reads = new Set<() => void>();
    private stopped = false;

    constructor(
        private store: BackendStore,
        private machines: BackendMachines,
        private chats: BackendChats
    ) {
        const main = (store.db.query('PRAGMA database_list').all() as { name: string; file: string }[]).find(
            row => row.name === 'main'
        );
        if (!main?.file) throw new Error('Chat uploads require a durable backend database');
        this.root = join(dirname(main.file), 'chat-uploads');
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        store.db.exec(`CREATE TABLE IF NOT EXISTS backend_chat_uploads (
            id TEXT PRIMARY KEY, spaceId TEXT NOT NULL, chatId TEXT NOT NULL, machineId TEXT NOT NULL, userId TEXT NOT NULL,
            name TEXT NOT NULL, mediaType TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
            state TEXT NOT NULL, requestSeq INTEGER, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS backend_chat_uploads_actor ON backend_chat_uploads(userId);
            CREATE INDEX IF NOT EXISTS backend_chat_uploads_request ON backend_chat_uploads(requestSeq);`);
        this.sweep();
        this.timer = setInterval(() => this.sweep(), 60_000);
    }

    private authorize(actor: BackendPrincipal, spaceId: string, chatId: string, machineId?: string) {
        if (
            this.stopped ||
            actor.kind !== 'client' ||
            actor.backendId !== this.store.backendId ||
            !this.store.isActiveUser(actor.userId)
        )
            throw new BackendError('forbidden');
        const chat = this.chats.requireReadable(actor, spaceId, chatId);
        if (chat.state !== 'ready' || (machineId && chat.machineId !== machineId))
            throw new BackendError('conflict', 'Chat is not ready');
        assertChatLifecycleMutable(this.store, chatId);
        this.store.assertSpaceWritable(spaceId);
        this.machines.authorizeOperation(actor, chat.machineId, 'chat.send.uploads', spaceId);
        return { machineId: chat.machineId, userId: actor.userId };
    }

    private row(id: string): UploadRow {
        if (!idOf(id)) throw new BackendError('not_found');
        const row = this.store.db.query('SELECT * FROM backend_chat_uploads WHERE id=?').get(id) as UploadRow | null;
        if (!row || row.expiresAt <= Date.now()) throw new BackendError('not_found');
        return row;
    }
    private discard(id: string): void {
        this.store.db.run('DELETE FROM backend_chat_uploads WHERE id=?', [id]);
        rmSync(join(this.root, id), { recursive: true, force: true });
    }

    async upload(
        current: () => BackendPrincipal,
        spaceId: string,
        chatId: string,
        request: Request,
        name: string | null
    ): Promise<BackendChatUpload> {
        this.sweep();
        const actor = current();
        const binding = this.authorize(actor, spaceId, chatId);
        const declaredLength = request.headers.get('content-length') ?? '';
        const size = /^\d+$/.test(declaredLength) ? Number(declaredLength) : NaN;
        if (
            !name?.trim() ||
            name.length > 1024 ||
            name.includes('\0') ||
            !Number.isSafeInteger(size) ||
            size < 1 ||
            !request.body
        )
            throw new BackendError('invalid', 'Upload needs a name, body and positive Content-Length');
        if (size > MAX_ATTACHMENT_BYTES) throw new BackendError('too_large', 'A file may be at most 25 MB');
        if ((request.headers.get('content-type')?.length ?? 0) > 255) throw new BackendError('invalid');
        const id = `upl_${randomUUID()}`;
        const row: UploadRow = {
            id,
            ...binding,
            spaceId,
            chatId,
            name: safeFileName(name),
            mediaType: mediaTypeOf(request.headers.get('content-type'), safeFileName(name)),
            size,
            sha256: '',
            state: 'writing',
            requestSeq: null,
            createdAt: Date.now(),
            expiresAt: Date.now() + UPLOAD_DEADLINE_MS,
        };
        this.store.db
            .transaction(() => {
                const all = this.store.db.query('SELECT userId,size,state FROM backend_chat_uploads').all() as {
                    userId: string;
                    size: number;
                    state: string;
                }[];
                const own = all.filter(value => value.userId === binding.userId);
                if (
                    all.length >= 128 ||
                    own.length >= 16 ||
                    all.reduce((n, v) => n + v.size, 0) + size > MAX_GLOBAL_BYTES ||
                    own.reduce((n, v) => n + v.size, 0) + size > MAX_ATTACHMENTS_BYTES_PER_MESSAGE ||
                    all.filter(v => v.state === 'writing').length >= 8 ||
                    own.filter(v => v.state === 'writing').length >= 2
                )
                    throw new BackendError('rate_limited', 'Upload quota reached');
                this.store.db.run('INSERT INTO backend_chat_uploads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [
                    row.id,
                    spaceId,
                    chatId,
                    row.machineId,
                    row.userId,
                    row.name,
                    row.mediaType,
                    size,
                    '',
                    'writing',
                    null,
                    row.createdAt,
                    row.expiresAt,
                ]);
            })
            .immediate();
        const abort = new AbortController();
        let done!: () => void;
        this.writes.set(
            abort,
            new Promise<void>(resolve => {
                done = resolve;
            })
        );
        const signal = AbortSignal.any([abort.signal, request.signal, AbortSignal.timeout(UPLOAD_DEADLINE_MS)]);
        const reader = request.body.getReader();
        const folder = join(this.root, id);
        const check = () => {
            signal.throwIfAborted();
            const who = current();
            if (who.kind !== 'client' || who.userId !== row.userId) throw new BackendError('forbidden');
            this.authorize(who, spaceId, chatId, row.machineId);
        };
        const cancel = () => {
            void reader.cancel().catch(() => undefined);
        };
        signal.addEventListener('abort', cancel, { once: true });
        try {
            mkdirSync(folder, { mode: 0o700 });
            const file = await open(join(folder, 'partial'), 'wx', 0o600);
            const hash = createHash('sha256');
            let received = 0;
            try {
                for (;;) {
                    check();
                    const next = await reader.read();
                    check();
                    if (next.done) break;
                    received += next.value.byteLength;
                    if (received > size || received > MAX_ATTACHMENT_BYTES) throw new BackendError('too_large');
                    hash.update(next.value);
                    for (let offset = 0; offset < next.value.byteLength; ) {
                        const { bytesWritten } = await file.write(next.value, offset, next.value.byteLength - offset);
                        if (!bytesWritten) throw new BackendError('conflict', 'Upload could not be written');
                        offset += bytesWritten;
                    }
                }
            } finally {
                await file.close();
            }
            check();
            if (received !== size) throw new BackendError('invalid', 'Upload length did not match');
            renameSync(join(folder, 'partial'), join(folder, 'content'));
            row.sha256 = hash.digest('hex');
            row.state = 'ready';
            row.expiresAt = Date.now() + BACKEND_CHAT_UPLOAD_TTL_MS;
            this.store.db.run("UPDATE backend_chat_uploads SET state='ready',sha256=?,expiresAt=? WHERE id=?", [
                row.sha256,
                row.expiresAt,
                id,
            ]);
            return publicUpload(row);
        } catch (error) {
            this.discard(id);
            if (error instanceof BackendError) throw error;
            throw new BackendError('conflict', 'Upload was interrupted');
        } finally {
            signal.removeEventListener('abort', cancel);
            await reader.cancel().catch(() => undefined);
            this.writes.delete(abort);
            done();
        }
    }

    status(actor: BackendPrincipal, spaceId: string, chatId: string, id: string): BackendChatUpload {
        const row = this.row(id);
        const who = this.authorize(actor, spaceId, chatId, row.machineId);
        if (row.userId !== who.userId || row.spaceId !== spaceId || row.chatId !== chatId || row.state === 'writing')
            throw new BackendError('not_found');
        return publicUpload(row);
    }
    remove(actor: BackendPrincipal, spaceId: string, chatId: string, id: string): void {
        this.status(actor, spaceId, chatId, id);
        if (this.row(id).state !== 'ready') throw new BackendError('conflict', 'Upload is already bound to a message');
        this.discard(id);
    }

    prepare(
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        ids: unknown,
        commandId: string
    ): { refs: BackendChatUploadRef[]; retry: boolean } {
        if (
            !Array.isArray(ids) ||
            ids.length < 1 ||
            ids.length > MAX_ATTACHMENTS_PER_MESSAGE ||
            !ids.every(idOf) ||
            new Set(ids).size !== ids.length
        )
            throw new BackendError('invalid', 'uploadIds must name 1 to 10 distinct uploads');
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        const previous = this.store.db
            .query(`SELECT m.payload FROM chat_commands c JOIN machine_requests m ON c.requestId=m.id AND c.actorUserId=m.requesterUserId
            WHERE c.chatId=? AND c.actorUserId=? AND c.id=? AND c.kind='send'`)
            .get(chatId, actor.userId, commandId) as { payload: string } | null;
        if (previous) {
            const refs = JSON.parse(previous.payload).uploads as BackendChatUploadRef[] | undefined;
            if (!refs || JSON.stringify(refs.map(ref => ref.id)) !== JSON.stringify(ids))
                throw new BackendError('conflict', 'The command ID was used for another command');
            return { refs, retry: true };
        }
        const who = this.authorize(actor, spaceId, chatId);
        const refs = ids.map(id => {
            const row = this.row(id);
            if (
                row.state !== 'ready' ||
                row.userId !== who.userId ||
                row.chatId !== chatId ||
                row.spaceId !== spaceId ||
                row.machineId !== who.machineId
            )
                throw new BackendError('not_found');
            return refOf(row);
        });
        if (refs.reduce((n, ref) => n + ref.size, 0) > MAX_ATTACHMENTS_BYTES_PER_MESSAGE)
            throw new BackendError('too_large');
        return { refs, retry: false };
    }

    claim(actor: BackendPrincipal, chatId: string, commandId: string, refs: BackendChatUploadRef[]): void {
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        const request = this.store.db
            .query('SELECT seq,expiresAt FROM machine_requests WHERE id=? AND requesterUserId=? AND chatId=? AND op=?')
            .get(`chat:${chatId}:${commandId}`, actor.userId, chatId, 'chat.send.uploads') as {
            seq: number;
            expiresAt: number;
        } | null;
        if (!request) throw new BackendError('conflict');
        for (const ref of refs) {
            const changed = this.store.db.run(
                "UPDATE backend_chat_uploads SET state='claimed',requestSeq=?,expiresAt=? WHERE id=? AND state='ready' AND userId=? AND chatId=?",
                [request.seq, request.expiresAt + 5 * 60_000, ref.id, actor.userId, chatId]
            ).changes;
            if (changed !== 1) throw new BackendError('conflict', 'Upload was already used');
        }
    }

    download(
        current: () => BackendPrincipal,
        id: string,
        requestId: string | null,
        signal: AbortSignal,
        head = false
    ): Response {
        if (!requestId || !/^[1-9][0-9]{0,15}$/.test(requestId)) throw new BackendError('invalid');
        const row = this.row(id);
        const check = () => {
            signal.throwIfAborted();
            const worker = current();
            if (
                this.stopped ||
                worker.kind !== 'worker' ||
                worker.backendId !== this.store.backendId ||
                worker.machineId !== row.machineId ||
                row.state !== 'claimed' ||
                row.requestSeq !== Number(requestId)
            )
                throw new BackendError('forbidden');
            const request = this.store.db.query('SELECT * FROM machine_requests WHERE seq=?').get(row.requestSeq) as {
                op: string;
                machineId: string;
                requesterUserId: string;
                spaceId: string;
                chatId: string;
                state: string;
                expiresAt: number;
                payload: string;
            } | null;
            if (
                !request ||
                request.op !== 'chat.send.uploads' ||
                request.machineId !== row.machineId ||
                request.chatId !== row.chatId ||
                request.spaceId !== row.spaceId ||
                request.requesterUserId !== row.userId ||
                !['pending', 'delivered', 'accepted'].includes(request.state) ||
                request.expiresAt <= Date.now()
            )
                throw new BackendError('not_found');
            this.authorize(
                { backendId: this.store.backendId, kind: 'client', userId: row.userId },
                row.spaceId,
                row.chatId,
                row.machineId
            );
            if (
                !(JSON.parse(request.payload).uploads as BackendChatUploadRef[]).some(
                    ref => JSON.stringify(refOf(ref)) === JSON.stringify(refOf(row))
                )
            )
                throw new BackendError('forbidden');
            this.row(id);
        };
        check();
        let fd: number;
        try {
            fd = openSync(join(this.root, id, 'content'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        } catch {
            throw new BackendError('not_found');
        }
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size !== row.size) {
            closeSync(fd);
            throw new BackendError('not_found');
        }
        const headers = {
            'content-type': row.mediaType,
            'content-length': String(row.size),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
        };
        if (head) {
            closeSync(fd);
            return new Response(null, { headers });
        }
        if (this.reads.size >= 16) {
            closeSync(fd);
            throw new BackendError('rate_limited');
        }
        let timer: ReturnType<typeof setTimeout>;
        const close = () => {
            if (fd !== -1) {
                closeSync(fd);
                fd = -1;
            }
            clearTimeout(timer);
            signal.removeEventListener('abort', close);
            this.reads.delete(close);
        };
        this.reads.add(close);
        signal.addEventListener('abort', close, { once: true });
        timer = setTimeout(close, UPLOAD_DEADLINE_MS);
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            pull: controller => {
                try {
                    check();
                    if (fd === -1) throw new BackendError('conflict');
                    const bytes = Buffer.alloc(Math.min(64 * 1024, row.size - sent));
                    const length = readSync(fd, bytes);
                    if (length === 0) {
                        if (sent !== row.size) throw new BackendError('conflict');
                        close();
                        controller.close();
                    } else {
                        sent += length;
                        controller.enqueue(bytes.subarray(0, length));
                    }
                } catch (error) {
                    close();
                    controller.error(error);
                }
            },
            cancel: close,
        });
        return new Response(body, { headers });
    }

    sweep(): void {
        const rows = this.store.db.query('SELECT * FROM backend_chat_uploads').all() as UploadRow[];
        for (const row of rows) {
            const request =
                row.requestSeq === null
                    ? null
                    : (this.store.db
                          .query('SELECT state,expiresAt FROM machine_requests WHERE seq=?')
                          .get(row.requestSeq) as { state: string; expiresAt: number } | null);
            if (
                row.expiresAt <= Date.now() ||
                (row.state === 'claimed' &&
                    (!request ||
                        !['pending', 'delivered', 'accepted'].includes(request.state) ||
                        request.expiresAt <= Date.now()))
            )
                this.discard(row.id);
        }
        const known = new Set(
            (this.store.db.query('SELECT id FROM backend_chat_uploads').all() as { id: string }[]).map(row => row.id)
        );
        for (const id of readdirSync(this.root))
            if (idOf(id) && !known.has(id)) rmSync(join(this.root, id), { recursive: true, force: true });
    }

    async stop(): Promise<void> {
        this.stopped = true;
        clearInterval(this.timer);
        for (const abort of this.writes.keys()) abort.abort();
        for (const close of [...this.reads]) close();
        await Promise.allSettled([...this.writes.values()]);
    }
}
