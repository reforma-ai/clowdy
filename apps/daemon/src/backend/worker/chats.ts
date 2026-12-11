import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_LOCAL_CHAT_PREFIX } from '@clowdy/protocol';

import { executeCommand, executeCommandAsync } from '../../commands';
import { runsOfChat } from '../../db/chats';
import { getItem, listItems } from '../../db/items';
import { getProject } from '../../db/projects';
import { getRun } from '../../db/runs';
import { requireChat } from '../../domain/chats';
import { requireProject } from '../../domain/projects';
import { defaultWorktreeBase, readRepository } from '../../domain/workspaces';
import { WorkspaceProvisioner } from '../../workspace-provisioning';
import { stageChatUploads } from './chatUploads';
import { settingsForProject } from './settings';
import { teamWorktreeBase } from './teamBase';

import type {
    ArchiveRetention,
    BackendChatAttachmentUpload,
    BackendChatWorkspace,
    BackendTranscriptEntry,
    Command,
    CommandResult,
    Project,
    Run,
} from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { RetentionPolicies } from '../../retention';
import type { PortableFolder } from '../../workspace-provisioning';
import type { WorkerOpContext, WorkerOps } from './ops';
import type { TranscriptRow, WorkerStore } from './store';

interface CreatePayload {
    spaceName: string;
    title: string;
    folders: PortableFolder[];
    folderId: string;
    workspace: BackendChatWorkspace;
    mode?: 'default' | 'autopilot';
    text?: string;
    gitIdentities?: Record<string, 'team' | 'personal'>;
}

const realpath = (path: string) => {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
};

function ok<T>(result: CommandResult): T {
    if (!result.ok) throw new Error(result.error.message);
    return result.data as T;
}

/**
 * Executes the backend's chats on this machine with the daemon's own commands: the provisioned Space folders become a local
 * project linked to the Space, a backend chat becomes a local chat, and its messages go through the chat's existing queue and
 * ACP run. What the local chat streams goes back as transcript entries through a durable outbox. Local IDs and paths never
 * leave the machine.
 */
export class WorkerChats {
    /** One operation at a time per chat: a message waits for the creation that came before it. */
    private readonly chains = new Map<string, Promise<unknown>>();
    private readonly spaces = new Map<string, Promise<{ projectId: string; folder: { id: string } }>>();
    private unsubscribe: (() => void) | undefined;
    /** Whether this machine executes any backend chat. */
    private routed = false;
    /** Set once the worker exists; entries wait in the outbox until then. */
    deliver: (row: TranscriptRow) => void = () => {};

    constructor(
        private readonly services: Services,
        private readonly store: WorkerStore,
        /** Machine-local folder for managed clones. */
        private readonly managedRoot: string
    ) {}

    static managedRootOf(workspacesDir: string): string {
        return join(workspacesDir, 'backend');
    }

    readonly ops: WorkerOps = {
        'chat.create': (payload, context) =>
            this.serial(context, async ({ backendId, spaceId, chatId }) => {
                if (this.store.chatLink(backendId, chatId)) return { chatId };
                await this.create(backendId, spaceId, chatId, payload as CreatePayload, context);
                return { chatId };
            }),
        'chat.send': (payload, context) =>
            this.serial(context, async ({ backendId, chatId }) => {
                const { text, mode, attachments, uploads } = (payload ?? {}) as {
                    text?: unknown;
                    mode?: unknown;
                    attachments?: BackendChatAttachmentUpload[];
                    uploads?: unknown;
                };
                if (uploads !== undefined) throw new Error('Upload references require the negotiated upload operation');
                if (typeof text !== 'string') throw new Error('The message is not text');
                const local = this.local(backendId, chatId);
                const attachmentIds = attachments?.length ? await this.upload(local, attachments) : undefined;
                this.send(local, text, context.actor.userId, mode === 'steer' ? 'steer' : 'queue', attachmentIds);
                return { queued: true };
            }),
        'chat.send.uploads': (payload, context) =>
            this.serial(context, async ({ backendId, spaceId, chatId }) => {
                const body = (payload ?? {}) as {
                    text?: unknown;
                    mode?: unknown;
                    uploads?: unknown;
                    attachments?: unknown;
                };
                if (
                    Object.keys(body).some(key => !['text', 'mode', 'uploads'].includes(key)) ||
                    typeof body.text !== 'string' ||
                    body.attachments !== undefined ||
                    !context.requestId ||
                    (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer')
                )
                    throw new Error('The routed upload message is invalid');
                const membership = this.store.membership(backendId);
                const link = this.store.chatLink(backendId, chatId);
                if (!membership || membership.machineId !== context.scope.machineId || !link || !link.folderId)
                    throw new Error('The routed upload context is not on this machine');
                const pinnedMembership = JSON.stringify(membership);
                const pinnedLink = JSON.stringify(link);
                const nativePlace = () => {
                    const chat = requireChat(this.services.store, link.localChatId);
                    return JSON.stringify({
                        projectId: chat.projectId,
                        folderId: chat.folderId,
                        parentChatId: chat.parentChatId,
                        workspace: chat.workspace && {
                            id: chat.workspace.id,
                            folderId: chat.workspace.folderId,
                            path: chat.workspace.path,
                        },
                    });
                };
                const pinnedPlace = nativePlace();
                const current = () => {
                    if (
                        JSON.stringify(this.store.membership(backendId)) !== pinnedMembership ||
                        JSON.stringify(this.store.chatLink(backendId, chatId)) !== pinnedLink ||
                        this.store.projectOf(backendId, spaceId) !== link.projectId
                    )
                        throw new Error('The routed upload membership or chat binding changed');
                    const chat = requireChat(this.services.store, link.localChatId);
                    if (chat.projectId !== link.projectId || nativePlace() !== pinnedPlace)
                        throw new Error('The routed upload project or place changed');
                    return requireProject(this.services.store, link.projectId);
                };
                current();
                const requestId = `backend-upload-${createHash('sha256').update(`${backendId}:${context.requestId}`).digest('hex')}`;
                const prior = this.services.store.commandResult(requestId);
                if (prior) {
                    ok(prior);
                    return { queued: true };
                }
                const staged = await stageChatUploads(
                    this.services,
                    membership,
                    context.requestId,
                    body.uploads,
                    current
                );
                try {
                    await staged.authorize();
                    current();
                    this.send(
                        link.localChatId,
                        body.text,
                        context.actor.userId,
                        body.mode === 'steer' ? 'steer' : 'queue',
                        staged.ids,
                        requestId
                    );
                    return { queued: true };
                } catch (error) {
                    staged.cleanup();
                    throw error;
                }
            }),
        'chat.edit': (payload, context) =>
            this.serial(context, async ({ backendId, chatId }) => {
                const { itemId, text } = (payload ?? {}) as { itemId?: unknown; text?: unknown };
                if (typeof itemId !== 'string' || typeof text !== 'string') throw new Error('The edit is not valid');
                const local = this.local(backendId, chatId);
                this.store.expectAuthor(local, context.actor.userId, text.trim());
                const result = await executeCommandAsync(
                    this.services,
                    this.command('chat.edit', { chatId: local, itemId, text })
                );
                if (!result.ok) {
                    this.store.takeAuthor(local, text.trim());
                    throw new Error(result.error.message);
                }
                return { edited: true };
            }),
        // Answers a question or decides an approval of a run of this chat, with the daemon's own commands. The item is read
        // here, not taken from the request: it must be a question or approval of a run of this very chat.
        'chat.respond': (payload, context) =>
            this.serial(context, async ({ backendId, chatId }) => {
                const { itemId, answer, decision } = (payload ?? {}) as {
                    itemId?: unknown;
                    answer?: unknown;
                    decision?: unknown;
                };
                if (typeof itemId !== 'string') throw new Error('The response names no item');
                const local = this.local(backendId, chatId);
                const { db } = this.services.store;
                const row = db.query('SELECT run_id AS runId, seq FROM stream_items WHERE id=?').get(itemId) as {
                    runId: string;
                    seq: number;
                } | null;
                const item = row && getItem(db, row.runId, row.seq);
                const run = row && getRun(db, row.runId);
                const owner = run && (run.chatId ?? getRun(db, run.rootRunId)?.chatId);
                if (!item || owner !== local) throw new Error('The question or request is not in this chat');
                if (item.body.kind === 'question' && typeof answer === 'string') {
                    ok(
                        executeCommand(
                            this.services,
                            this.command('run.answer', { runId: item.runId, questionId: item.body.questionId, answer })
                        )
                    );
                    return { answered: true };
                }
                if (item.body.kind === 'approval' && typeof decision === 'string') {
                    // Letting a request through for the rest of the run is the owner's alone, whatever the backend sent.
                    if (decision === 'allow_always' && !context.actor.owner)
                        throw new Error("Only the machine's owner can allow a request for the rest of the run");
                    ok(
                        executeCommand(
                            this.services,
                            this.command('run.decide', {
                                runId: item.runId,
                                approvalId: item.body.approvalId,
                                decision,
                            })
                        )
                    );
                    return { decided: decision };
                }
                throw new Error('The response does not fit the item');
            }),
        // The new chat is the request's chat; the fork waits for the source chat's own operations.
        'chat.fork': (payload, context) => {
            const { sourceChatId, itemId } = (payload ?? {}) as { sourceChatId?: unknown; itemId?: unknown };
            if (typeof sourceChatId !== 'string' || typeof itemId !== 'string')
                return Promise.reject(new Error('The fork is not valid'));
            return this.serial(context, ({ backendId, chatId }) =>
                this.chain(`${backendId}:${sourceChatId}`, async () => {
                    if (this.store.chatLink(backendId, chatId)) return { chatId };
                    const source = this.store.chatLink(backendId, sourceChatId);
                    if (!source) throw new Error('The chat is not on this machine');
                    const { chat } = ok<{ chat: { id: string } }>(
                        await executeCommandAsync(
                            this.services,
                            this.command('chat.fork', { chatId: source.localChatId, itemId })
                        )
                    );
                    this.store.linkChat({
                        backendId,
                        chatId,
                        localChatId: chat.id,
                        projectId: source.projectId,
                        folderId: source.folderId,
                        gitIdentity: source.gitIdentity,
                    });
                    this.routed = true;
                    this.resync(backendId, chatId, chat.id);
                    return { chatId };
                })
            );
        },
        'chat.cancel': (_payload, context) =>
            this.serial(context, async ({ backendId, chatId }) => {
                const chat = requireChat(this.services.store, this.local(backendId, chatId));
                if (!chat.orchestratorRunId) return { cancelled: 0 };
                const { cancelled } = ok<{ cancelled: string[] }>(
                    executeCommand(this.services, this.command('run.cancel', { runId: chat.orchestratorRunId }))
                );
                return { cancelled: cancelled.length };
            }),
    };

    private serial<T>(
        { scope }: WorkerOpContext,
        work: (scope: { backendId: string; spaceId: string; chatId: string }) => Promise<T>
    ): Promise<T> {
        const { backendId, spaceId, chatId } = scope;
        if (!spaceId || !chatId) return Promise.reject(new Error('A chat operation names its Space and chat'));
        return this.chain(`${backendId}:${chatId}`, () => work({ backendId, spaceId, chatId }));
    }

    /** Runs `work` after everything queued under `key`. */
    private chain<T>(key: string, work: () => Promise<T>): Promise<T> {
        const next = (this.chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
        this.chains.set(key, next);
        void next
            .finally(() => {
                if (this.chains.get(key) === next) this.chains.delete(key);
            })
            .catch(() => undefined);
        return next;
    }

    private local(backendId: string, chatId: string): string {
        const link = this.store.chatLink(backendId, chatId);
        if (!link) throw new Error('The chat is not on this machine');
        return link.localChatId;
    }

    private command(type: Command['type'], fields: Record<string, unknown>): Command {
        return { requestId: `backend-${crypto.randomUUID()}`, type, ...fields } as unknown as Command;
    }

    private async create(
        backendId: string,
        spaceId: string,
        chatId: string,
        payload: CreatePayload,
        context: WorkerOpContext
    ): Promise<void> {
        if (!payload || !Array.isArray(payload.folders) || typeof payload.folderId !== 'string')
            throw new Error('The chat has no folders');
        const identities = payload.gitIdentities;
        const gitFolders = payload.folders.filter(folder => folder.git);
        if (gitFolders.length && (!identities || typeof identities !== 'object' || Array.isArray(identities)))
            throw new Error('Choose a Git identity for every repository');
        if (identities && Object.keys(identities).some(id => !gitFolders.some(folder => folder.id === id)))
            throw new Error('Unknown Git identity folder');
        const links = this.store.folderLinks(backendId, spaceId);
        for (const folder of gitFolders) {
            const identity = identities?.[folder.id];
            if (identity !== 'team' && identity !== 'personal')
                throw new Error('Choose a Git identity for every repository');
            if (identity === 'personal' && !context.actor.owner)
                throw new Error('Personal Git requires the machine owner');
            if (identity === 'team' && !links.some(link => link.folderId === folder.id))
                throw new Error('Team repository must be provisioned through scoped Git access');
        }
        // One preparation per Space at a time: the provisioner refuses a second one on the same folder as busy.
        const key = `${backendId}:${spaceId}`;
        const turn = (this.spaces.get(key) ?? Promise.resolve())
            .catch(() => undefined)
            .then(() => this.prepare(backendId, spaceId, payload));
        this.spaces.set(key, turn);
        void turn
            .finally(() => {
                if (this.spaces.get(key) === turn) this.spaces.delete(key);
            })
            .catch(() => undefined);
        const { projectId, folder } = await turn;
        let workspace: Record<string, unknown> | undefined;
        if (payload.workspace?.mode === 'worktree') {
            // Shared choices of the Space; a backend that cannot answer leaves the daemon's default prefix, never local settings.
            const settings = await settingsForProject(this.services.config.dataDir, projectId).catch(() => undefined);
            let teamBase = payload.workspace.base;
            const team = payload.gitIdentities?.[payload.folderId] === 'team';
            if (team && teamBase === undefined) {
                const repository = await readRepository(folder);
                teamBase = defaultWorktreeBase(this.services.store, repository);
                if (repository.head?.detached && teamBase === repository.head.branch) teamBase = repository.head.commit;
            }
            workspace = {
                mode: 'new',
                ...(team
                    ? { base: await teamWorktreeBase(folder.path, teamBase) }
                    : payload.workspace.base
                      ? { base: payload.workspace.base }
                      : {}),
                ...(settings?.values.branchPrefix && { branchPrefix: settings.values.branchPrefix }),
            };
        }
        const { chat } = ok<{ chat: { id: string } }>(
            await executeCommandAsync(
                this.services,
                this.command('chat.create', {
                    projectId,
                    folderId: folder.id,
                    ...((payload.mode === 'default' || payload.mode === 'autopilot') && { mode: payload.mode }),
                    ...(typeof payload.title === 'string' && payload.title.trim() && { title: payload.title }),
                    ...(workspace && { workspace }),
                })
            )
        );
        const gitIdentity = identities?.[payload.folderId];
        this.store.linkChat({
            backendId,
            chatId,
            localChatId: chat.id,
            projectId,
            folderId: payload.folderId,
            gitIdentity: gitIdentity === 'team' || gitIdentity === 'personal' ? gitIdentity : null,
        });
        this.routed = true;
        if (typeof payload.text === 'string') this.send(chat.id, payload.text, context.actor.userId);
    }

    /** Provisions every Space folder and the local project; returns the local folder of the chat. */
    private async prepare(backendId: string, spaceId: string, payload: CreatePayload) {
        // Folder definitions come from the backend's records; physical roots only from this machine's own configuration.
        const prepared = [];
        for (const folder of payload.folders) {
            const denyClone =
                payload.gitIdentities?.[folder.id] === 'team'
                    ? async () => {
                          throw new Error('Team repository must be provisioned through scoped Git access');
                      }
                    : undefined;
            prepared.push(
                ...(await new WorkspaceProvisioner(
                    this.managedRoot,
                    this.store.folderLinks(backendId, spaceId),
                    denyClone
                ).prepare({ backendId, spaceId, folders: [folder], workspace: { mode: 'root' } }))
            );
        }
        const projectId = await this.project(
            backendId,
            spaceId,
            payload.spaceName,
            prepared.map(item => item.rootPath)
        );
        const project = requireProject(this.services.store, projectId);
        const root = prepared.find(item => item.folderId === payload.folderId);
        const folder = root && project.folders.find(item => realpath(item.path) === realpath(root.rootPath));
        if (!folder) throw new Error('The chat folder is not prepared on this machine');
        return { projectId, folder };
    }

    /** The local project of the Space, made on first use and given every folder the Space has. */
    private async project(backendId: string, spaceId: string, name: string, roots: string[]): Promise<string> {
        const { store } = this.services;
        const linked = this.store.projectOf(backendId, spaceId);
        const project = linked ? getProject(store.db, linked) : undefined;
        if (!project) {
            const added = ok<{ project: Project }>(
                await executeCommandAsync(
                    this.services,
                    this.command('project.add', { name: name || 'Space', folders: roots })
                )
            ).project;
            this.store.link(added.id, backendId, spaceId);
            void this.refreshRetention();
            return added.id;
        }
        const known = new Set(project.folders.map(folder => realpath(folder.path)));
        const missing = roots.filter(root => !known.has(realpath(root)));
        if (missing.length)
            ok(
                await executeCommandAsync(
                    this.services,
                    this.command('project.update', {
                        projectId: project.id,
                        folders: [
                            ...project.folders.map(folder => ({ id: folder.id })),
                            ...missing.map(path => ({ path })),
                        ],
                    })
                )
            );
        return project.id;
    }

    /** Stores small routed files as the daemon's own uploads to the chat's project. */
    private async upload(localChatId: string, files: BackendChatAttachmentUpload[]): Promise<string[]> {
        const project = requireProject(this.services.store, requireChat(this.services.store, localChatId).projectId);
        const ids: string[] = [];
        for (const file of files) {
            const bytes = new Uint8Array(Buffer.from(file.data, 'base64'));
            const attachment = await this.services.attachments.upload(project, {
                name: file.name,
                contentType: file.mediaType ?? null,
                body: (async function* () {
                    yield bytes;
                })(),
                declaredLength: bytes.length,
            });
            ids.push(attachment.id);
        }
        return ids;
    }

    private send(
        localChatId: string,
        text: string,
        userId: string,
        mode: 'queue' | 'steer' = 'queue',
        attachmentIds?: string[],
        requestId?: string
    ): void {
        this.store.expectAuthor(localChatId, userId, text.trim());
        const result = executeCommand(
            this.services,
            this.command('chat.send', {
                chatId: localChatId,
                text,
                mode,
                ...(attachmentIds && { attachmentIds }),
                ...(requestId && { requestId }),
            })
        );
        if (!result.ok) {
            this.store.takeAuthor(localChatId, text.trim());
            throw new Error(result.error.message);
        }
    }

    /** Forwards what routed chats stream, and at start every item they have, since the process may have stopped mid-send. */
    start(refreshMs = 10 * 60_000): void {
        void this.refreshRetention();
        this.retentionTimer = setInterval(() => void this.refreshRetention(), refreshMs);
        this.retentionTimer.unref?.();
        const { store } = this.services;
        const links = this.store.chatLinks();
        this.routed = links.length > 0;
        for (const link of links) this.resync(link.backendId, link.chatId, link.localChatId);
        this.unsubscribe = store.subscribe(events => {
            // A machine that executes no backend chat and reports no local chat's task work pays nothing per event.
            if (!this.routed && !this.store.hasLocalTaskChats()) return;
            for (const { data } of events) {
                try {
                    // Items of a machine with no routed chat never leave it: skip the lookups for each streamed item.
                    if (data.type === 'stream.item') {
                        if (!this.routed) continue;
                        const link = this.linkOfRun(data.item.runId);
                        if (link) this.item(link.backendId, link.chatId, data.item, false);
                    } else if (data.type === 'stream.truncated') {
                        if (!this.routed) continue;
                        const link = this.linkOfRun(data.runId);
                        if (link)
                            this.enqueue(link.backendId, link.chatId, null, {
                                kind: 'truncate',
                                runId: data.runId,
                                fromSeq: data.fromSeq,
                            });
                    } else if (data.type === 'run.upserted' && data.run.role === 'orchestrator' && data.run.chatId) {
                        const link = this.store.chatOfLocal(data.run.chatId);
                        if (link) this.status(link.backendId, link.chatId, data.run);
                        // A local chat on a backend task reports its run status, and nothing else of it leaves the machine.
                        else
                            for (const backendId of this.store.localTaskBackends(data.run.chatId))
                                this.status(backendId, `${BACKEND_LOCAL_CHAT_PREFIX}${data.run.chatId}`, data.run);
                    }
                } catch (error) {
                    console.error(
                        '[clowdy] transcript entry not queued:',
                        error instanceof Error ? error.message : error
                    );
                }
            }
        });
    }

    /**
     * Archive retention of linked projects: the Space's resolved policy. Until it was read once, a linked project keeps its archived
     * chats (`never`): neither the local choice nor a guess deletes Space work. A failed read keeps the last known policy.
     */
    readonly policies: RetentionPolicies = {
        of: projectId => (this.store.linkOf(projectId) ? (this.retention.get(projectId) ?? 'never') : undefined),
        all: () => [...this.retention.values()],
    };
    private readonly retention = new Map<string, ArchiveRetention>();
    private retentionTimer: ReturnType<typeof setInterval> | undefined;

    async refreshRetention(): Promise<void> {
        const links = this.store.projectLinks();
        for (const projectId of this.retention.keys())
            if (!links.some(link => link.projectId === projectId)) this.retention.delete(projectId);
        await Promise.all(
            links.map(async ({ projectId }) => {
                const settings = await settingsForProject(this.services.config.dataDir, projectId).catch(
                    () => undefined
                );
                const value = settings?.values.archiveRetention;
                if (value !== undefined) this.retention.set(projectId, value);
            })
        );
    }

    /** Queues every item and the status a routed chat has now; the backend ignores what it already holds. */
    private resync(backendId: string, chatId: string, localChatId: string): void {
        const { db } = this.services.store;
        for (const run of runsOfChat(db, localChatId)) {
            for (const item of listItems(db, run.id, -1)) this.item(backendId, chatId, item, true);
            const full = getRun(db, run.id);
            if (full?.role === 'orchestrator') this.status(backendId, chatId, full);
        }
    }

    stop(): void {
        if (this.retentionTimer) clearInterval(this.retentionTimer);
        this.unsubscribe?.();
    }

    private linkOfRun(runId: string) {
        const run = getRun(this.services.store.db, runId);
        const chatId = run?.chatId ?? (run && getRun(this.services.store.db, run.rootRunId)?.chatId);
        return chatId ? this.store.chatOfLocal(chatId) : undefined;
    }

    private item(
        backendId: string,
        chatId: string,
        item: Extract<BackendTranscriptEntry, { kind: 'item' }>['item'],
        resync: boolean
    ) {
        const link = this.store.chatLink(backendId, chatId);
        const body = item.body;
        const actorUserId =
            !resync && link && body.kind === 'user' && !body.from
                ? this.store.takeAuthor(link.localChatId, body.text)
                : undefined;
        this.enqueue(backendId, chatId, `item:${item.id}`, {
            kind: 'item',
            item,
            ...(actorUserId && { actorUserId }),
        });
    }

    private status(backendId: string, chatId: string, run: Run) {
        this.enqueue(backendId, chatId, 'status', { kind: 'status', runStatus: run.status });
    }

    private enqueue(backendId: string, chatId: string, key: string | null, entry: BackendTranscriptEntry) {
        this.deliver(this.store.enqueueTranscript(backendId, chatId, key, entry));
    }
}
