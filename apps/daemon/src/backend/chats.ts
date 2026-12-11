import { BACKEND_CHAT_ATTACHMENT_BYTES, BACKEND_LOCAL_CHAT_PREFIX } from '@clowdy/protocol';

import { isRemoteGitUrl } from '../workspace-provisioning/gitRemote';
import { REVOKED, UNDELIVERED_EARLIER } from './machines';
import { BackendError, nameOf } from './store';
import { assertChatLifecycleMutable } from './worktreeRemovals';

import type {
    BackendChat,
    BackendChatAttachmentUpload,
    BackendChatCommand,
    BackendChatItem,
    BackendChatWorkspace,
    BackendFolder,
    BackendMachineRequest,
    BackendPrincipal,
    BackendSpace,
    BackendTask,
    BackendTaskChatActivity,
    BackendTranscriptEntry,
    StreamItem,
} from '@clowdy/protocol';
import type { BackendChatUploads } from './chatUploads';
import type { BackendMachines } from './machines';
import type { BackendStore } from './store';
import type { BackendTasks } from './tasks';

const MAX_TEXT = 100_000;
const MAX_ITEM = 900 * 1024;
const CHAT_TTL = 60 * 60_000;
const newId = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;
const invalid = (detail: string) => new BackendError('invalid', detail);

interface ChatRow {
    id: string;
    spaceId: string;
    machineId: string;
    visibility: 'private' | 'team';
    creatorUserId: string;
    title: string;
    folderId: string | null;
    workspace: string;
    state: BackendChat['state'];
    error: string | null;
    runStatus: string | null;
    seq: number;
    createdAt: number;
    updatedAt: number;
    mode: 'default' | 'autopilot';
}
interface CommandRow {
    chatId: string;
    actorUserId: string;
    id: string;
    kind: BackendChatCommand['kind'];
    text: string | null;
    requestId: string;
    createdAt: number;
}

function printable(value: unknown, what: string): string {
    if (typeof value !== 'string' || !value || value.length > 200 || !/^[\x21-\x7e]+$/.test(value))
        throw invalid(`${what} is not valid`);
    return value;
}
function messageText(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT || value.includes('\0'))
        throw invalid(`The message must be text up to ${MAX_TEXT} characters`);
    return value;
}
/** Small files a routed message carries inline; anything larger is refused rather than relayed. */
function attachmentsOf(value: unknown): BackendChatAttachmentUpload[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.length || value.length > 10) throw invalid('attachments must be 1 to 10 files');
    let total = 0;
    const files = value.map(file => {
        const { name, mediaType, data } = (file ?? {}) as Record<string, unknown>;
        if (typeof name !== 'string' || !name.trim() || name.length > 200 || name.includes('\0'))
            throw invalid('An attachment needs a name');
        if (mediaType !== undefined && (typeof mediaType !== 'string' || mediaType.length > 200))
            throw invalid('An attachment media type is text');
        if (typeof data !== 'string' || !data || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
            throw invalid('Attachment data is base64 and not empty');
        const size = Buffer.from(data, 'base64').length;
        if (!size) throw invalid('Attachment data is base64 and not empty');
        total += size;
        return { name, ...(mediaType !== undefined && { mediaType }), data };
    });
    if (total > BACKEND_CHAT_ATTACHMENT_BYTES)
        throw new BackendError(
            'invalid',
            `unsupported: files over ${BACKEND_CHAT_ATTACHMENT_BYTES / 1024} KB in total cannot be routed to a machine`
        );
    return files;
}

function workspaceOf(value: unknown): BackendChatWorkspace {
    if (value === undefined) return { mode: 'root' };
    const choice = value as BackendChatWorkspace;
    if (choice?.mode === 'root') return { mode: 'root' };
    if (choice?.mode === 'worktree') {
        if (choice.base === undefined) return { mode: 'worktree' };
        if (typeof choice.base !== 'string' || !choice.base || choice.base.length > 300 || choice.base.startsWith('-'))
            throw invalid('The worktree base must be a branch name');
        return { mode: 'worktree', base: choice.base };
    }
    throw invalid("The workspace is { mode: 'root' } or { mode: 'worktree', base? }");
}

/**
 * Chats of Spaces, pinned to one machine each. The backend owns their metadata, routed commands with the acting user, task links
 * and the transcript the machine reports; the machine owns the session, queue, files and recovery. Reading a chat needs Space
 * membership (and being its creator for a private chat); acting on it also needs use of its machine, which the machine requests
 * check again before every delivery. Nothing here touches the machine's files, terminals or credentials.
 */
export class BackendChats {
    uploadFiles?: BackendChatUploads;
    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines,
        private readonly tasks: BackendTasks
    ) {
        machines.onSettled = () => this.reconcile();
    }

    private get db() {
        return this.store.db;
    }

    private member(actor: BackendPrincipal, spaceId: string): { space: BackendSpace; userId: string } {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') throw new BackendError('forbidden');
        return { space: this.store.space(actor, spaceId), userId: actor.userId };
    }

    // Folders

    private folder(row: { id: string; spaceId: string; name: string; gitUrl: string | null }): BackendFolder {
        return { id: row.id, spaceId: row.spaceId, name: row.name, git: row.gitUrl ? { url: row.gitUrl } : null };
    }

    folders(actor: BackendPrincipal, spaceId: string): BackendFolder[] {
        this.member(actor, spaceId);
        return this.foldersOf(spaceId);
    }

    private foldersOf(spaceId: string): BackendFolder[] {
        return (
            this.db.query('SELECT * FROM space_folders WHERE spaceId=? ORDER BY createdAt, id').all(spaceId) as {
                id: string;
                spaceId: string;
                name: string;
                gitUrl: string | null;
            }[]
        ).map(row => this.folder(row));
    }

    createFolder(actor: BackendPrincipal, spaceId: string, body: Record<string, unknown>): BackendFolder {
        const name = nameOf(body.name as string);
        let gitUrl: string | null = null;
        if (body.gitUrl !== undefined) {
            if (!isRemoteGitUrl(body.gitUrl))
                throw invalid('The Git URL must be an HTTPS or SSH remote without credentials');
            gitUrl = body.gitUrl;
        }
        return this.db
            .transaction(() => {
                const { space } = this.member(actor, spaceId);
                this.store.assertTeamAdmin(actor, space.teamId);
                this.store.assertSpaceWritable(spaceId);
                const row = { id: newId('fld'), spaceId, name, gitUrl };
                this.db.run('INSERT INTO space_folders VALUES (?,?,?,?,?)', [
                    row.id,
                    spaceId,
                    name,
                    gitUrl,
                    Date.now(),
                ]);
                return this.folder(row);
            })
            .immediate();
    }

    // Chats

    private chat(row: ChatRow): BackendChat {
        if (
            this.db
                .query('SELECT 1 FROM backend_chat_dispositions WHERE chatId=? AND deletedAt IS NOT NULL')
                .get(row.id)
        )
            throw new BackendError('not_found', 'Chat not found');
        const disposition = this.db
            .query('SELECT archivedAt FROM backend_chat_dispositions WHERE chatId=?')
            .get(row.id) as { archivedAt: number | null } | null;
        const taskIds = (
            this.db.query('SELECT taskId FROM chat_tasks WHERE chatId=? ORDER BY taskId').all(row.id) as {
                taskId: string;
            }[]
        ).map(link => link.taskId);
        return {
            id: row.id,
            ...(disposition?.archivedAt != null && { archivedAt: disposition.archivedAt }),
            spaceId: row.spaceId,
            machineId: row.machineId,
            visibility: 'private',
            creatorUserId: row.creatorUserId,
            title: row.title,
            folderId: row.folderId,
            workspace: JSON.parse(row.workspace),
            state: row.state,
            ...(row.error && { error: row.error }),
            taskIds,
            runStatus: row.runStatus,
            seq: row.seq,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            mode: row.mode,
        };
    }

    private readable(row: ChatRow, userId: string): boolean {
        return row.creatorUserId === userId;
    }

    /** A chat the client reads; a private chat of someone else reads as missing. */
    private readRow(actor: BackendPrincipal, spaceId: string, chatId: string): { row: ChatRow; userId: string } {
        const { userId } = this.member(actor, spaceId);
        const row = this.db
            .query('SELECT * FROM chats WHERE id=? AND spaceId=?')
            .get(chatId, spaceId) as ChatRow | null;
        if (
            !row ||
            this.db
                .query('SELECT 1 FROM backend_chat_dispositions WHERE chatId=? AND deletedAt IS NOT NULL')
                .get(chatId) ||
            !this.readable(row, userId)
        )
            throw new BackendError('not_found', 'Chat not found');
        return { row, userId };
    }

    list(actor: BackendPrincipal, spaceId: string): BackendChat[] {
        const { userId } = this.member(actor, spaceId);
        this.reconcile();
        return (this.db.query('SELECT * FROM chats WHERE spaceId=? ORDER BY createdAt, id').all(spaceId) as ChatRow[])
            .filter(
                row =>
                    this.readable(row, userId) &&
                    !this.db
                        .query('SELECT 1 FROM backend_chat_dispositions WHERE chatId=? AND deletedAt IS NOT NULL')
                        .get(row.id)
            )
            .map(row => this.chat(row));
    }

    /** Current readable canonical chat, without enumerating command history during bounded binary streaming. */
    requireReadable(actor: BackendPrincipal, spaceId: string, chatId: string): BackendChat {
        return this.chat(this.readRow(actor, spaceId, chatId).row);
    }

    get(
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string
    ): { chat: BackendChat; commands: BackendChatCommand[] } {
        const { row } = this.readRow(actor, spaceId, chatId);
        this.machines.expire(row.machineId);
        this.reconcile();
        const fresh = this.db.query('SELECT * FROM chats WHERE id=?').get(chatId) as ChatRow;
        const commands = this.db
            .query('SELECT * FROM chat_commands WHERE chatId=? ORDER BY createdAt, id')
            .all(chatId) as CommandRow[];
        return { chat: this.chat(fresh), commands: commands.map(command => this.command(command, row.machineId)) };
    }

    items(
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        after: string | null
    ): { seq: number; items: BackendChatItem[] } {
        const { row } = this.readRow(actor, spaceId, chatId);
        const from = after === null ? 0 : Number(after);
        if (!Number.isInteger(from) || from < 0) throw invalid('after must be a sequence number');
        const rows = this.db
            .query('SELECT * FROM chat_items WHERE chatId=? AND seq>? ORDER BY seq')
            .all(chatId, from) as { seq: number; itemId: string; body: string | null; actorUserId: string | null }[];
        return {
            seq: row.seq,
            items: rows.map(item => ({
                seq: item.seq,
                itemId: item.itemId,
                item: item.body === null ? null : (JSON.parse(item.body) as StreamItem),
                actorUserId: item.actorUserId,
            })),
        };
    }

    private requestOf(machineId: string, command: CommandRow): BackendMachineRequest | null {
        const row = this.db
            .query('SELECT state, error FROM machine_requests WHERE machineId=? AND requesterUserId=? AND id=?')
            .get(machineId, command.actorUserId, command.requestId) as {
            state: BackendMachineRequest['state'];
            error: string | null;
        } | null;
        return row as BackendMachineRequest | null;
    }

    private command(row: CommandRow, machineId: string): BackendChatCommand {
        const request = this.requestOf(machineId, row);
        return {
            id: row.id,
            chatId: row.chatId,
            kind: row.kind,
            actorUserId: row.actorUserId,
            ...(row.text !== null && { text: row.text }),
            state: request?.state ?? 'failed',
            ...((request?.error ?? (request ? undefined : 'The request is gone')) && {
                error: request?.error ?? 'The request is gone',
            }),
            createdAt: row.createdAt,
        };
    }

    /**
     * Records the command and its machine request in one transaction. The request ID is the chat and the client's command ID, so
     * a retry returns the same command and never a second execution.
     */
    private route(
        row: Pick<ChatRow, 'id' | 'spaceId' | 'machineId'>,
        actor: BackendPrincipal,
        userId: string,
        commandId: string,
        kind: BackendChatCommand['kind'],
        payload: Record<string, unknown>,
        text: string | null,
        /** A retry must carry the same payload; a create or fork retry is compared by its own fields instead. */
        comparePayload = true
    ): BackendChatCommand {
        assertChatLifecycleMutable(this.store, row.id);
        const requestId = `chat:${row.id}:${commandId}`;
        const existing = this.db
            .query('SELECT * FROM chat_commands WHERE chatId=? AND actorUserId=? AND id=?')
            .get(row.id, userId, commandId) as CommandRow | null;
        if (existing) {
            const stored = this.db
                .query('SELECT payload FROM machine_requests WHERE machineId=? AND requesterUserId=? AND id=?')
                .get(row.machineId, userId, existing.requestId) as { payload: string } | null;
            // The whole payload (mode, files and their bytes) decides; the error names none of it.
            if (
                existing.kind !== kind ||
                existing.text !== text ||
                (comparePayload && stored?.payload !== JSON.stringify(payload))
            )
                throw new BackendError('conflict', 'The command ID was used for another command');
            return this.command(existing, row.machineId);
        }
        this.machines.createRequest(
            actor,
            row.machineId,
            {
                requestId,
                op: kind === 'send' && payload.uploads ? 'chat.send.uploads' : `chat.${kind}`,
                payload,
                spaceId: row.spaceId,
                chatId: row.id,
                ttlMs: CHAT_TTL,
            },
            true
        );
        const command: CommandRow = {
            chatId: row.id,
            actorUserId: userId,
            id: commandId,
            kind,
            text,
            requestId,
            createdAt: Date.now(),
        };
        this.db.run('INSERT INTO chat_commands VALUES (?,?,?,?,?,?,?)', [
            command.chatId,
            command.actorUserId,
            command.id,
            command.kind,
            command.text,
            command.requestId,
            command.createdAt,
        ]);
        this.db.run('UPDATE chats SET updatedAt=? WHERE id=?', [command.createdAt, row.id]);
        return this.command(command, row.machineId);
    }

    /** Every Git folder needs an explicit identity before any machine work is queued. */
    initialIdentities(
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        raw: unknown
    ): Record<string, 'team' | 'personal'> {
        const { userId } = this.member(actor, spaceId);
        const machine = this.machines.get(actor, machineId, false);
        const folders = this.foldersOf(spaceId).filter(folder => folder.git);
        if (raw === undefined && folders.length === 0) return {};
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw invalid('Choose an identity for every Git folder');
        const values = raw as Record<string, unknown>;
        if (
            Object.keys(values).length !== folders.length ||
            folders.some(folder => !Object.hasOwn(values, folder.id)) ||
            Object.values(values).some(value => value !== 'team' && value !== 'personal')
        )
            throw invalid('Choose an identity for every Git folder');
        if (Object.values(values).includes('personal') && machine.ownerUserId !== userId)
            throw new BackendError('forbidden');
        return values as Record<string, 'team' | 'personal'>;
    }

    preflightCreate(actor: BackendPrincipal, spaceId: string, body: Record<string, unknown>) {
        this.member(actor, spaceId);
        this.store.assertSpaceWritable(spaceId);
        printable(body.commandId, 'commandId');
        const machineId = printable(body.machineId, 'machineId');
        const identities = this.initialIdentities(actor, spaceId, machineId, body.gitIdentities);
        if (body.visibility !== undefined && !['private', 'team'].includes(body.visibility as string))
            throw invalid('Invalid visibility');
        const workspace = workspaceOf(body.workspace);
        const folders = this.foldersOf(spaceId);
        const folderId = body.folderId === undefined ? folders[0]?.id : printable(body.folderId, 'folderId');
        const folder = folders.find(item => item.id === folderId);
        if (!folder) throw new BackendError('not_found');
        if (workspace.mode === 'worktree' && !folder.git) throw invalid('A worktree needs a Git folder');
        if (body.text !== undefined) messageText(body.text);
        if (body.title !== undefined) nameOf(body.title as string);
        if (body.taskId !== undefined) {
            const taskId = printable(body.taskId, 'taskId');
            this.tasks.prepare(actor, spaceId);
            const prior = this.db
                .query(
                    "SELECT 1 FROM chat_commands JOIN chats ON chats.id=chat_commands.chatId WHERE chats.spaceId=? AND chat_commands.actorUserId=? AND chat_commands.id=? AND chat_commands.kind='create'"
                )
                .get(spaceId, actor.kind === 'client' ? actor.userId : '', body.commandId as string);
            if (!prior) this.tasks.startable(spaceId, taskId);
        }
        return identities;
    }

    create(
        actor: BackendPrincipal,
        spaceId: string,
        body: Record<string, unknown>
    ): { chat: BackendChat; command: BackendChatCommand } {
        const { space, userId } = this.member(actor, spaceId);
        this.store.assertSpaceWritable(spaceId);
        const commandId = printable(body.commandId, 'commandId');
        const machineId = printable(body.machineId, 'machineId');
        const gitIdentities = this.initialIdentities(actor, spaceId, machineId, body.gitIdentities);
        const visibility = 'private';
        const workspace = workspaceOf(body.workspace);
        const mode = body.mode ?? 'default';
        if (mode !== 'default' && mode !== 'autopilot') throw invalid("mode is 'default' or 'autopilot'");
        const folders = this.foldersOf(spaceId);
        const folderId = body.folderId === undefined ? (folders[0]?.id ?? null) : printable(body.folderId, 'folderId');
        if (!folders.length) throw invalid('The Space has no folders yet');
        const folder = folders.find(item => item.id === folderId);
        if (!folder) throw new BackendError('not_found', 'Folder not found');
        if (workspace.mode === 'worktree' && !folder.git) throw invalid('A worktree needs a Git folder');
        let text = body.text === undefined ? null : messageText(body.text);
        const taskRef = body.taskId === undefined ? null : printable(body.taskId, 'taskId');
        if (taskRef) this.tasks.prepare(actor, spaceId);
        return this.db
            .transaction(() => {
                // A retry of the same creation returns the chat it made.
                const prior = this.db
                    .query(
                        `SELECT chats.* FROM chat_commands JOIN chats ON chats.id=chat_commands.chatId
                        WHERE chat_commands.actorUserId=? AND chat_commands.id=? AND chat_commands.kind='create' AND chats.spaceId=?`
                    )
                    .get(userId, commandId, spaceId) as ChatRow | null;
                if (prior) {
                    const request = this.db
                        .query('SELECT payload FROM machine_requests WHERE id=?')
                        .get(`chat:${prior.id}:${commandId}`) as { payload: string } | null;
                    const original = request && JSON.parse(request.payload).gitIdentities;
                    if (
                        !original ||
                        Object.keys(gitIdentities).some(key => original[key] !== gitIdentities[key]) ||
                        Object.keys(original).length !== Object.keys(gitIdentities).length
                    )
                        throw new BackendError('conflict', 'The command ID was used for another identity');
                    if (
                        prior.machineId !== machineId ||
                        prior.mode !== mode ||
                        prior.folderId !== folder.id ||
                        prior.workspace !== JSON.stringify(workspace) ||
                        (text !== null && text !== this.createText(prior))
                    )
                        throw new BackendError('conflict', 'The command ID was used for another chat');
                    return {
                        chat: this.chat(prior),
                        command: this.route(
                            prior,
                            actor,
                            userId,
                            commandId,
                            'create',
                            {},
                            this.createText(prior),
                            false
                        ),
                    };
                }
                const task = taskRef ? this.tasks.startable(spaceId, taskRef) : null;
                if (task && text === null)
                    text = `Work on task ${task.key}: ${task.title}${task.description ? `\n\n${task.description}` : ''}`;
                const title =
                    body.title === undefined
                        ? (task?.title ?? text?.trim().split('\n')[0]?.slice(0, 80) ?? 'New chat')
                        : nameOf(body.title as string);
                const now = Date.now();
                const row: ChatRow = {
                    id: newId('cht'),
                    spaceId,
                    machineId,
                    visibility,
                    creatorUserId: userId,
                    title,
                    folderId: folder.id,
                    workspace: JSON.stringify(workspace),
                    mode,
                    state: 'pending',
                    error: null,
                    runStatus: null,
                    seq: 0,
                    createdAt: now,
                    updatedAt: now,
                };
                this.insertChat(row);
                if (task) {
                    this.db.run('INSERT INTO chat_tasks VALUES (?,?)', [row.id, task.id]);
                    this.db.run('INSERT OR IGNORE INTO machine_chat_tasks VALUES (?,?)', [row.id, task.id]);
                    // Durable intent bound to exactly this machine and chat; it settles with the creation.
                    this.tasks.insertClaim(task, spaceId, machineId, row.id, undefined, { kind: 'user', userId });
                    this.db.run('UPDATE task_spaces SET revision=revision+1 WHERE spaceId=?', [spaceId]);
                }
                const command = this.route(
                    row,
                    actor,
                    userId,
                    commandId,
                    'create',
                    {
                        gitIdentities,
                        spaceName: space.name,
                        title,
                        folders: folders.map(item => ({ id: item.id, ...(item.git && { git: item.git }) })),
                        folderId: folder.id,
                        workspace,
                        mode,
                        ...(text !== null && { text }),
                    },
                    text
                );
                return { chat: this.chat(row), command };
            })
            .immediate();
    }

    private insertChat(row: ChatRow): void {
        this.db.run('INSERT INTO chats VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
            row.id,
            row.spaceId,
            row.machineId,
            row.visibility,
            row.creatorUserId,
            row.title,
            row.folderId,
            row.workspace,
            row.state,
            row.error,
            row.runStatus,
            row.seq,
            row.createdAt,
            row.updatedAt,
            row.mode,
        ]);
        this.db.run(
            `INSERT OR IGNORE INTO machine_chats (id, spaceId, machineId, projectId, ownerUserId, runStatus, createdAt, updatedAt)
            VALUES (?, ?, ?, '', ?, ?, ?, ?)`,
            [row.id, row.spaceId, row.machineId, row.creatorUserId, row.runStatus, row.createdAt, row.updatedAt]
        );
    }

    private requireUsable(chatId: string): void {
        const current = this.db.query('SELECT state FROM chats WHERE id=?').get(chatId) as { state: string };
        if (current.state === 'failed') throw new BackendError('conflict', 'The chat could not be created');
    }

    private createText(row: ChatRow): string | null {
        return (
            (
                this.db.query("SELECT text FROM chat_commands WHERE chatId=? AND kind='create'").get(row.id) as {
                    text: string | null;
                } | null
            )?.text ?? null
        );
    }

    send(actor: BackendPrincipal, spaceId: string, chatId: string, body: Record<string, unknown>): BackendChatCommand {
        const { row, userId } = this.readRow(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        this.store.assertSpaceWritable(spaceId);
        const commandId = printable(body.commandId, 'commandId');
        if (body.uploadIds !== undefined && body.attachments !== undefined)
            throw invalid('Choose uploads or inline attachments');
        const attachments = attachmentsOf(body.attachments);
        const text = (attachments || body.uploadIds !== undefined) && body.text === '' ? '' : messageText(body.text);
        if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer')
            throw invalid("mode is 'queue' or 'steer'");
        const mode = (body.mode as 'queue' | 'steer' | undefined) ?? 'queue';
        return this.db
            .transaction(() => {
                this.requireUsable(chatId);
                if (body.uploadIds !== undefined && !this.uploadFiles) throw invalid('File uploads are unavailable');
                const batch =
                    body.uploadIds === undefined
                        ? undefined
                        : this.uploadFiles!.prepare(actor, spaceId, chatId, body.uploadIds, commandId);
                const command = this.route(
                    row,
                    actor,
                    userId,
                    commandId,
                    'send',
                    { text, mode, ...(attachments && { attachments }), ...(batch && { uploads: batch.refs }) },
                    text
                );
                if (batch && !batch.retry) this.uploadFiles!.claim(actor, chatId, commandId, batch.refs);
                return command;
            })
            .immediate();
    }

    /** Rewrites the chat from one of the caller's own messages, as the daemon's `chat.edit` does. */
    edit(actor: BackendPrincipal, spaceId: string, chatId: string, body: Record<string, unknown>): BackendChatCommand {
        const { row, userId } = this.readRow(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        this.store.assertSpaceWritable(spaceId);
        const commandId = printable(body.commandId, 'commandId');
        const itemId = printable(body.itemId, 'itemId');
        const text = messageText(body.text);
        return this.db
            .transaction(() => {
                this.requireUsable(chatId);
                // A successful edit replaces its original item, so validate retries against the stored command first.
                const retried = this.db
                    .query('SELECT 1 FROM chat_commands WHERE chatId=? AND actorUserId=? AND id=?')
                    .get(chatId, userId, commandId);
                if (retried) return this.route(row, actor, userId, commandId, 'edit', { itemId, text }, text);
                const item = this.db
                    .query('SELECT body, actorUserId FROM chat_items WHERE chatId=? AND itemId=?')
                    .get(chatId, itemId) as { body: string | null; actorUserId: string | null } | null;
                if (!item?.body || (JSON.parse(item.body) as StreamItem).body.kind !== 'user')
                    throw new BackendError('not_found', 'Message not found');
                if (item.actorUserId !== userId) throw new BackendError('forbidden', 'Only its sender edits a message');
                // An edit drops everything after the message: in a shared chat it must not take someone else's words with it.
                const { runId, itemSeq } = this.db
                    .query('SELECT runId, itemSeq FROM chat_items WHERE chatId=? AND itemId=?')
                    .get(chatId, itemId) as { runId: string; itemSeq: number };
                const others = this.db
                    .query(
                        `SELECT 1 FROM chat_items WHERE chatId=? AND runId=? AND itemSeq>? AND body IS NOT NULL
                        AND json_extract(body,'$.body.kind')='user' AND json_extract(body,'$.body.from') IS NULL
                        AND (actorUserId IS NULL OR actorUserId!=?) LIMIT 1`
                    )
                    .get(chatId, runId, itemSeq, userId);
                const waiting = this.db
                    .query(
                        `SELECT 1 FROM chat_commands JOIN machine_requests ON machine_requests.machineId=?
                            AND machine_requests.requesterUserId=chat_commands.actorUserId AND machine_requests.id=chat_commands.requestId
                        WHERE chat_commands.chatId=? AND chat_commands.kind IN ('send','edit') AND chat_commands.actorUserId!=?
                        AND machine_requests.state IN ('pending','delivered','accepted') LIMIT 1`
                    )
                    .get(row.machineId, chatId, userId);
                if (others || waiting)
                    throw new BackendError(
                        'conflict',
                        'Editing this message would remove later messages of other people; fork the chat from here instead'
                    );
                return this.route(row, actor, userId, commandId, 'edit', { itemId, text }, text);
            })
            .immediate();
    }

    /** A new chat of the caller's on the same machine, with the conversation up to `itemId` (the daemon's `chat.fork`). */
    fork(
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        body: Record<string, unknown>
    ): { chat: BackendChat; command: BackendChatCommand } {
        const { row: source, userId } = this.readRow(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        this.store.assertSpaceWritable(spaceId);
        const commandId = printable(body.commandId, 'commandId');
        const itemId = printable(body.itemId, 'itemId');
        const visibility = 'private';
        const title = body.title === undefined ? `${source.title} (fork)`.slice(0, 200) : nameOf(body.title as string);
        return this.db
            .transaction(() => {
                const prior = this.db
                    .query(
                        `SELECT chats.* FROM chat_commands JOIN chats ON chats.id=chat_commands.chatId
                        WHERE chat_commands.actorUserId=? AND chat_commands.id=? AND chat_commands.kind='fork' AND chats.spaceId=?`
                    )
                    .get(userId, commandId, spaceId) as ChatRow | null;
                const text = `${chatId}:${itemId}`;
                if (prior) {
                    return {
                        chat: this.chat(prior),
                        command: this.route(prior, actor, userId, commandId, 'fork', {}, text, false),
                    };
                }
                this.requireUsable(chatId);
                const item = this.db
                    .query('SELECT body FROM chat_items WHERE chatId=? AND itemId=?')
                    .get(chatId, itemId) as { body: string | null } | null;
                if (!item?.body) throw new BackendError('not_found', 'Message not found');
                const now = Date.now();
                const row: ChatRow = {
                    ...source,
                    id: newId('cht'),
                    visibility,
                    creatorUserId: userId,
                    title,
                    state: 'pending',
                    error: null,
                    runStatus: null,
                    seq: 0,
                    createdAt: now,
                    updatedAt: now,
                };
                this.insertChat(row);
                // Snapshot provenance before dispatch: the source may be edited while the fork is offline.
                this.db.run(
                    `INSERT INTO chat_fork_senders (chatId, itemSeq, text, actorUserId)
                    SELECT ?, source.itemSeq, json_extract(source.body,'$.body.text'), MIN(source.actorUserId)
                    FROM chat_items source JOIN chat_items point ON point.chatId=source.chatId AND point.itemId=?
                    WHERE source.chatId=? AND source.runId=point.runId AND source.itemSeq<=point.itemSeq
                    AND source.body IS NOT NULL AND json_extract(source.body,'$.body.kind')='user'
                    AND json_extract(source.body,'$.body.from') IS NULL
                    GROUP BY source.itemSeq, json_extract(source.body,'$.body.text')
                    HAVING COUNT(*)=COUNT(source.actorUserId) AND COUNT(DISTINCT source.actorUserId)=1`,
                    [row.id, itemId, chatId]
                );
                // The command's text names the source and the message, so a retry with another one is a conflict.
                const command = this.route(
                    row,
                    actor,
                    userId,
                    commandId,
                    'fork',
                    { sourceChatId: chatId, itemId },
                    text
                );
                return { chat: this.chat(row), command };
            })
            .immediate();
    }

    /**
     * Answers an open question or decides an open approval of the chat's run, as the daemon's `run.answer` and `run.decide` do on
     * the machine. Any member who may act on the chat responds; letting a request through for the rest of the run is the owner's.
     */
    respond(
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        body: Record<string, unknown>
    ): BackendChatCommand {
        const { row, userId } = this.readRow(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        this.store.assertSpaceWritable(spaceId);
        const commandId = printable(body.commandId, 'commandId');
        const itemId = printable(body.itemId, 'itemId');
        return this.db
            .transaction(() => {
                this.requireUsable(chatId);
                const stored = this.db
                    .query('SELECT body FROM chat_items WHERE chatId=? AND itemId=?')
                    .get(chatId, itemId) as { body: string | null } | null;
                const item = stored?.body ? (JSON.parse(stored.body) as StreamItem).body : null;
                if (item?.kind === 'question') {
                    if (body.decision !== undefined) throw invalid('A question takes an answer');
                    const answer = messageText(body.answer);
                    // A retry of the same response returns it even though the question is answered by now; the item is part of what it repeats.
                    return this.route(
                        row,
                        actor,
                        userId,
                        commandId,
                        'respond',
                        { itemId, answer },
                        `${itemId} answer:${answer}`
                    );
                }
                if (item?.kind === 'approval') {
                    const decision = body.decision;
                    if (
                        body.answer !== undefined ||
                        typeof decision !== 'string' ||
                        !item.decisions.includes(decision as never)
                    )
                        throw invalid('The decision must be one the request offers');
                    if (decision === 'allow_always') {
                        const machine = this.db
                            .query('SELECT ownerUserId FROM machines WHERE id=?')
                            .get(row.machineId) as {
                            ownerUserId: string;
                        };
                        if (machine.ownerUserId !== userId)
                            throw new BackendError(
                                'forbidden',
                                "Only the machine's owner can allow a request for the rest of the run"
                            );
                    }
                    return this.route(
                        row,
                        actor,
                        userId,
                        commandId,
                        'respond',
                        { itemId, decision },
                        `${itemId} decision:${decision}`
                    );
                }
                throw new BackendError('not_found', 'Question or request not found');
            })
            .immediate();
    }

    /** The unambiguous sender recorded when this fork was accepted, independent of later source edits. */
    private inheritedSender(chatId: string, itemSeq: number, text: string): string | null {
        const row = this.db
            .query('SELECT actorUserId FROM chat_fork_senders WHERE chatId=? AND itemSeq=? AND text=?')
            .get(chatId, itemSeq, text) as { actorUserId: string } | null;
        return row?.actorUserId ?? null;
    }

    /** Its sender takes back a command that has not reached the machine. */
    withdraw(actor: BackendPrincipal, spaceId: string, chatId: string, commandId: string): BackendChatCommand {
        const { row, userId } = this.readRow(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        const command = this.db
            .query('SELECT * FROM chat_commands WHERE chatId=? AND actorUserId=? AND id=?')
            .get(chatId, userId, commandId) as CommandRow | null;
        if (!command) throw new BackendError('not_found', 'Command not found');
        this.machines.withdraw(actor, row.machineId, command.requestId);
        return this.command(command, row.machineId);
    }

    cancel(
        actor: BackendPrincipal,
        spaceId: string,
        chatId: string,
        body: Record<string, unknown>
    ): BackendChatCommand {
        const { row, userId } = this.readRow(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        const commandId = printable(body.commandId, 'commandId');
        return this.db.transaction(() => this.route(row, actor, userId, commandId, 'cancel', {}, null)).immediate();
    }

    /** A reader of the chat, or the worker of the machine the chat is pinned to, lists a task in the chat. */
    linkTask(actor: BackendPrincipal, spaceId: string, chatId: string, body: Record<string, unknown>): BackendChat {
        this.chatOf(actor, spaceId, chatId);
        assertChatLifecycleMutable(this.store, chatId);
        this.tasks.link(spaceId, chatId, printable(body.taskId, 'taskId'));
        const legacy = this.db.query('SELECT * FROM chats WHERE id=?').get(chatId) as ChatRow | null;
        if (legacy) return this.chat(legacy);
        const mc = this.db.query('SELECT * FROM machine_chats WHERE id=? AND spaceId=?').get(chatId, spaceId) as {
            id: string;
            spaceId: string;
            machineId: string;
            ownerUserId: string;
            runStatus: string | null;
            createdAt: number;
            updatedAt: number;
        };
        const taskIds = (
            this.db.query('SELECT taskId FROM machine_chat_tasks WHERE chatId=? ORDER BY taskId').all(chatId) as {
                taskId: string;
            }[]
        ).map(link => link.taskId);
        return {
            id: mc.id,
            spaceId: mc.spaceId,
            machineId: mc.machineId,
            visibility: 'private',
            creatorUserId: mc.ownerUserId,
            title: '',
            folderId: null,
            workspace: { mode: 'root' },
            state: 'ready',
            runStatus: mc.runStatus,
            mode: 'default',
            seq: 0,
            taskIds,
            createdAt: mc.createdAt,
            updatedAt: mc.updatedAt,
        };
    }

    /** The chat's task list: for a reader of the chat, or the worker of its machine. */
    linkedTasks(actor: BackendPrincipal, spaceId: string, chatId: string): BackendTask[] {
        this.chatOf(actor, spaceId, chatId);
        return this.tasks.chatTasks(spaceId, chatId);
    }

    /**
     * The chats working on a task as a member sees them. A chat the member reads comes whole (ID, title, machine, state); another
     * member's private chat comes as who works in it, its state and run status only, so the task shows that work goes on without
     * its title, messages or history.
     */
    taskActivity(actor: BackendPrincipal, spaceId: string, taskRef: string): BackendTaskChatActivity[] {
        const { userId } = this.member(actor, spaceId);
        this.tasks.prepare(actor, spaceId);
        this.reconcile();
        const ref = printable(taskRef, 'task');
        const { chatIds, claimChatId } = this.tasks.taskChats(spaceId, ref);
        const seen = new Set<string>();
        const fromRegistry = chatIds.flatMap((chatId): BackendTaskChatActivity[] => {
            const row = this.db
                .query('SELECT * FROM chats WHERE id=? AND spaceId=?')
                .get(chatId, spaceId) as ChatRow | null;
            if (row) {
                if (
                    this.db
                        .query('SELECT 1 FROM backend_chat_dispositions WHERE chatId=? AND deletedAt IS NOT NULL')
                        .get(row.id)
                )
                    return [];
                seen.add(row.id);
                const claim = row.id === claimChatId;
                if (!this.readable(row, userId))
                    return [
                        {
                            readable: false as const,
                            visibility: 'private' as const,
                            creatorUserId: row.creatorUserId,
                            state: row.state,
                            runStatus: row.runStatus,
                            claim,
                        },
                    ];
                return [
                    {
                        readable: true as const,
                        chatId: row.id,
                        title: row.title,
                        machineId: row.machineId,
                        visibility: 'private',
                        creatorUserId: row.creatorUserId,
                        state: row.state,
                        runStatus: row.runStatus,
                        claim,
                        updatedAt: row.updatedAt,
                    },
                ];
            }
            const mc = this.db.query('SELECT * FROM machine_chats WHERE id=? AND spaceId=?').get(chatId, spaceId) as {
                id: string;
                machineId: string;
                ownerUserId: string;
                runStatus: string | null;
            } | null;
            if (!mc) return [];
            try {
                const { machine } = this.store.spaceFor(
                    { backendId: this.store.backendId, kind: 'worker', machineId: mc.machineId },
                    spaceId
                );
                if (!machine) return [];
            } catch (error) {
                if (error instanceof BackendError) return [];
                throw error;
            }
            seen.add(mc.id);
            return [
                {
                    readable: false as const,
                    visibility: 'private' as const,
                    creatorUserId: mc.ownerUserId,
                    state: 'ready' as const,
                    runStatus: mc.runStatus,
                    claim: mc.id === claimChatId,
                    local: true as const,
                    ...(mc.ownerUserId === userId && {
                        localChat: { machineId: mc.machineId, localChatId: mc.id },
                    }),
                },
            ];
        });
        // A local chat stays on its machine: others see who works and how far; only its creator learns where it is.
        const locals = this.tasks
            .localChats(spaceId, ref)
            .filter(local => !seen.has(local.localChatId))
            .map(
                (local): BackendTaskChatActivity => ({
                    readable: false,
                    visibility: 'private',
                    creatorUserId: local.ownerUserId,
                    state: 'ready',
                    runStatus: local.runStatus,
                    claim: local.localChatId === claimChatId,
                    local: true,
                    ...(local.ownerUserId === userId && {
                        localChat: { machineId: local.machineId, localChatId: local.localChatId },
                    }),
                })
            );
        return fromRegistry.concat(locals);
    }

    private chatOf(actor: BackendPrincipal, spaceId: string, chatId: string): void {
        if (actor.kind === 'worker') this.tasks.requireOwnChat(actor, spaceId, chatId);
        else this.readRow(actor, spaceId, chatId);
        if (
            this.db
                .query('SELECT 1 FROM backend_chat_dispositions WHERE chatId=? AND deletedAt IS NOT NULL')
                .get(chatId)
        )
            throw new BackendError('not_found', 'Chat not found');
        this.tasks.prepare(actor, spaceId);
    }

    /**
     * Settles what waits on a creation request that reached its end: the chat becomes ready, or failed with the reason, and the
     * task claim made with it is accepted or failed. Idempotent; runs after every request change and before chat reads.
     */
    reconcile(): void {
        // No silent skip: a command that never reached the machine fails the later pending commands of its chat that were
        // written before it failed. A withdrawal is the sender's own choice and holds nothing back.
        this.db.run(
            `UPDATE machine_requests SET state='failed', error=?, updatedAt=? WHERE state='pending' AND chatId IS NOT NULL
            AND op IN ('chat.create','chat.send','chat.edit','chat.fork') AND EXISTS (SELECT 1 FROM machine_requests e
                WHERE e.machineId=machine_requests.machineId AND e.chatId=machine_requests.chatId AND e.seq<machine_requests.seq
                AND e.op NOT IN ('chat.cancel','chat.respond') AND e.updatedAt>=machine_requests.createdAt
                AND (e.state='expired' OR (e.state='failed' AND e.error IN (?,?))))`,
            [UNDELIVERED_EARLIER, Date.now(), REVOKED, UNDELIVERED_EARLIER]
        );
        const rows = this.db
            .query(
                `SELECT chats.id, chats.spaceId, machine_requests.state, machine_requests.error FROM chats
                JOIN chat_commands ON chat_commands.chatId=chats.id AND chat_commands.kind IN ('create','fork')
                JOIN machine_requests ON machine_requests.machineId=chats.machineId
                    AND machine_requests.requesterUserId=chat_commands.actorUserId AND machine_requests.id=chat_commands.requestId
                WHERE chats.state='pending' AND machine_requests.state IN ('completed','failed','expired')`
            )
            .all() as { id: string; spaceId: string; state: string; error: string | null }[];
        if (!rows.length) return;
        this.db
            .transaction(() => {
                const now = Date.now();
                for (const row of rows) {
                    const ready = row.state === 'completed';
                    const error = ready
                        ? null
                        : (row.error ??
                          (row.state === 'expired' ? 'The machine did not take the chat in time' : 'Failed'));
                    this.db.run("UPDATE chats SET state=?, error=?, updatedAt=? WHERE id=? AND state='pending'", [
                        ready ? 'ready' : 'failed',
                        error,
                        now,
                        row.id,
                    ]);
                    // Only the claim the creation made (a member's task start); an agent's own claims settle themselves. A task
                    // closed meanwhile does not get an accepted claim.
                    const mine = "chatId=? AND state='pending' AND json_extract(actor,'$.kind')='user'";
                    let changes = 0;
                    if (ready)
                        changes += this.db.run(
                            `UPDATE task_claims SET state='accepted', updatedAt=? WHERE ${mine} AND taskId IN (SELECT tasks.id FROM tasks
                            JOIN task_statuses ON task_statuses.id=tasks.statusId WHERE task_statuses.category NOT IN ('done','canceled'))`,
                            [now, row.id]
                        ).changes;
                    changes += this.db.run(
                        `UPDATE task_claims SET state='failed', reason=?, updatedAt=? WHERE ${mine}`,
                        [error ?? 'The task was closed before the chat started', now, row.id]
                    ).changes;
                    if (changes)
                        this.db.run('UPDATE task_spaces SET revision=revision+1 WHERE spaceId=?', [row.spaceId]);
                }
            })
            .immediate();
    }

    /**
     * A transcript entry from the machine the chat is pinned to; anything else is dropped. Applying an entry again changes
     * nothing: only a different item body takes a new sequence number.
     */
    ingest(machineId: string, chatId: unknown, entry: BackendTranscriptEntry): void {
        if (typeof chatId !== 'string' || !entry || typeof entry !== 'object') return;
        // A machine's own local chat reports only its run status for the tasks it recorded; no item of it is ever kept.
        if (chatId.startsWith(BACKEND_LOCAL_CHAT_PREFIX)) {
            if (entry.kind === 'status')
                this.tasks.localChatStatus(machineId, chatId.slice(BACKEND_LOCAL_CHAT_PREFIX.length), entry.runStatus);
            return;
        }
        const chat = this.db
            .query(
                'SELECT chats.machineId, chats.spaceId, machines.ownerUserId FROM chats JOIN machines ON machines.id=chats.machineId WHERE chats.id=?'
            )
            .get(chatId) as { machineId: string; spaceId: string; ownerUserId: string } | null;
        if (
            !chat ||
            chat.machineId !== machineId ||
            this.db
                .query('SELECT 1 FROM backend_chat_dispositions WHERE chatId=? AND deletedAt IS NOT NULL')
                .get(chatId)
        )
            return;
        // The machine writes for its owner: once the owner no longer reaches the Space, nothing more enters its chats.
        try {
            this.store.spaceFor({ backendId: this.store.backendId, kind: 'worker', machineId }, chat.spaceId);
        } catch (error) {
            if (error instanceof BackendError) return;
            throw error;
        }
        this.db
            .transaction(() => {
                const next = () => {
                    const { seq } = this.db
                        .query('UPDATE chats SET seq=seq+1, updatedAt=? WHERE id=? RETURNING seq')
                        .get(Date.now(), chatId) as { seq: number };
                    return seq;
                };
                if (entry.kind === 'status') {
                    if (typeof entry.runStatus !== 'string' || entry.runStatus.length > 40) return;
                    this.db.run('UPDATE chats SET runStatus=? WHERE id=? AND (runStatus IS NULL OR runStatus!=?)', [
                        entry.runStatus,
                        chatId,
                        entry.runStatus,
                    ]);
                    this.db.run(
                        'UPDATE machine_chats SET runStatus=? WHERE id=? AND (runStatus IS NULL OR runStatus!=?)',
                        [entry.runStatus, chatId, entry.runStatus]
                    );
                    return;
                }
                if (entry.kind === 'truncate') {
                    if (typeof entry.runId !== 'string' || !Number.isInteger(entry.fromSeq)) return;
                    const gone = this.db
                        .query(
                            'SELECT itemId FROM chat_items WHERE chatId=? AND runId=? AND itemSeq>=? AND body IS NOT NULL'
                        )
                        .all(chatId, entry.runId, entry.fromSeq) as { itemId: string }[];
                    for (const { itemId } of gone)
                        this.db.run('UPDATE chat_items SET body=NULL, seq=? WHERE chatId=? AND itemId=?', [
                            next(),
                            chatId,
                            itemId,
                        ]);
                    return;
                }
                if (entry.kind !== 'item') return;
                const item = entry.item;
                if (
                    !item ||
                    typeof item.id !== 'string' ||
                    typeof item.runId !== 'string' ||
                    !Number.isInteger(item.seq) ||
                    !item.body ||
                    typeof item.body !== 'object'
                )
                    return;
                const body = JSON.stringify(item);
                if (body.length > MAX_ITEM) return;
                // The acting user is kept only when that user routed a message to this chat; a message a fork copied keeps
                // the sender of the source's message it copies (same position and words in the source chat).
                const actorUserId =
                    typeof entry.actorUserId === 'string' &&
                    this.db
                        .query(
                            "SELECT 1 FROM chat_commands WHERE chatId=? AND actorUserId=? AND kind IN ('create','send','edit')"
                        )
                        .get(chatId, entry.actorUserId)
                        ? entry.actorUserId
                        : item.body.kind === 'user' && !item.body.from
                          ? this.inheritedSender(chatId, item.seq, item.body.text)
                          : null;
                const existing = this.db
                    .query('SELECT body, actorUserId FROM chat_items WHERE chatId=? AND itemId=?')
                    .get(chatId, item.id) as { body: string | null; actorUserId: string | null } | null;
                if (existing && existing.body === body && (existing.actorUserId === actorUserId || !actorUserId))
                    return;
                const seq = next();
                this.db.run(
                    `INSERT INTO chat_items VALUES (?,?,?,?,?,?,?) ON CONFLICT(chatId, itemId) DO UPDATE SET runId=excluded.runId,
                    itemSeq=excluded.itemSeq, seq=excluded.seq, body=excluded.body, actorUserId=COALESCE(excluded.actorUserId, chat_items.actorUserId)`,
                    [chatId, item.id, item.runId, item.seq, seq, body, actorUserId]
                );
            })
            .immediate();
    }
}
