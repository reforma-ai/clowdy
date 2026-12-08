import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { executeCommand, executeCommandAsync } from '../../commands';
import { runsOfChat } from '../../db/chats';
import { listItems } from '../../db/items';
import { getProject } from '../../db/projects';
import { getRun } from '../../db/runs';
import { requireChat } from '../../domain/chats';
import { requireProject } from '../../domain/projects';
import { WorkspaceProvisioner } from '../../workspace-provisioning';
import { settingsForProject } from './settings';

import type {
    BackendChatWorkspace,
    BackendTranscriptEntry,
    Command,
    CommandResult,
    Project,
    Run,
} from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { PortableFolder } from '../../workspace-provisioning';
import type { WorkerOpContext, WorkerOps } from './ops';
import type { TranscriptRow, WorkerStore } from './store';

interface CreatePayload {
    spaceName: string;
    title: string;
    folders: PortableFolder[];
    folderId: string;
    workspace: BackendChatWorkspace;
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
                const text = (payload as { text?: unknown })?.text;
                if (typeof text !== 'string') throw new Error('The message is not text');
                this.send(this.local(backendId, chatId), text, context.actor.userId);
                return { queued: true };
            }),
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
        const key = `${backendId}:${chatId}`;
        const next = (this.chains.get(key) ?? Promise.resolve())
            .catch(() => undefined)
            .then(() => work({ backendId, spaceId, chatId }));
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
            if (identity === 'team' && payload.workspace?.mode === 'worktree')
                throw new Error('Team worktree provisioning requires scoped fetch support');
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
            workspace = {
                mode: 'new',
                ...(payload.workspace.base && { base: payload.workspace.base }),
                ...(settings?.values.branchPrefix && { branchPrefix: settings.values.branchPrefix }),
            };
        }
        const { chat } = ok<{ chat: { id: string } }>(
            await executeCommandAsync(
                this.services,
                this.command('chat.create', {
                    projectId,
                    folderId: folder.id,
                    ...(typeof payload.title === 'string' && payload.title.trim() && { title: payload.title }),
                    ...(workspace && { workspace }),
                })
            )
        );
        this.store.linkChat({ backendId, chatId, localChatId: chat.id, projectId });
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

    private send(localChatId: string, text: string, userId: string): void {
        this.store.expectAuthor(localChatId, userId, text.trim());
        const result = executeCommand(
            this.services,
            this.command('chat.send', { chatId: localChatId, text, mode: 'queue' })
        );
        if (!result.ok) {
            this.store.takeAuthor(localChatId, text.trim());
            throw new Error(result.error.message);
        }
    }

    /** Forwards what routed chats stream, and at start every item they have, since the process may have stopped mid-send. */
    start(): void {
        const { store } = this.services;
        const links = this.store.chatLinks();
        this.routed = links.length > 0;
        for (const link of links)
            for (const run of runsOfChat(store.db, link.localChatId)) {
                for (const item of listItems(store.db, run.id, -1)) this.item(link.backendId, link.chatId, item, true);
                const full = getRun(store.db, run.id);
                if (full?.role === 'orchestrator') this.status(link.backendId, link.chatId, full);
            }
        this.unsubscribe = store.subscribe(events => {
            // A machine that executes no backend chat pays nothing per event.
            if (!this.routed) return;
            for (const { data } of events) {
                try {
                    if (data.type === 'stream.item') {
                        const link = this.linkOfRun(data.item.runId);
                        if (link) this.item(link.backendId, link.chatId, data.item, false);
                    } else if (data.type === 'stream.truncated') {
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

    stop(): void {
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
