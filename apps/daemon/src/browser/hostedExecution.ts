import { randomUUID } from 'node:crypto';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { authenticatedWorkerAuthority, getRunOwner, registerAuthenticatedWorkerAuthority } from '../actor';
import { getChat } from '../db/chats';
import { getProject } from '../db/projects';
import { getRun, getRunWork } from '../db/runs';
import { registeredPlaceForPath, resolvePlace, workingFolder } from '../domain/places';
import { SharedHostedGrant } from './hostedGrant';

import type { ActorContext } from '../actor';
import type { Store } from '../store';
import type { BrowserOwner } from './broker';

type Authority = NonNullable<ReturnType<typeof authenticatedWorkerAuthority>>;
export interface HostedExecution {
    readonly executionId: string;
    readonly owner: Readonly<BrowserOwner>;
    readonly projectId: string;
    readonly daemonId: string;
    readonly actor: ActorContext;
    readonly place: Readonly<{ folderId: string; workspaceId?: string }>;
    readonly enrollmentId: string;
    readonly lifetime: AbortSignal;
}
interface Entry {
    binding: HostedExecution;
    authority: Authority;
    identity: string;
    abort: AbortController;
    unsubscribe?: () => void;
    grant?: SharedHostedGrant;
}

/** Authenticated eligibility only; it neither selects a browser nor enables hosted tools. */
export class HostedExecutions {
    private readonly entries = new Map<string, Entry>();
    private readonly staged = new Set<string>();
    private readonly required = new Map<string, string>();
    private readonly unsubscribeStore: () => void;
    constructor(
        private readonly store: Store,
        readonly daemonId = randomUUID(),
        private readonly options: { captureCloudGrant?: boolean } = {}
    ) {
        this.unsubscribeStore = store.subscribe(() => {
            for (const entry of this.entries.values()) this.read(entry.binding.owner);
            for (const runId of this.required.keys()) {
                const run = getRun(store.db, runId);
                if (!run || isTerminalRunStatus(run.status)) this.required.delete(runId);
            }
        });
    }

    private facts(runId: string, actor: ActorContext, proof: Authority) {
        const run = getRun(this.store.db, runId);
        if (
            !run?.chatId ||
            isTerminalRunStatus(run.status) ||
            getRunOwner(this.store.db, runId) ||
            !actor.owner ||
            actor.workerScope?.backendId !== proof.backendId ||
            actor.workerScope?.machineId !== proof.machineId ||
            actor.workerScope?.enrollmentId !== proof.enrollmentId ||
            actor.backendId !== proof.backendId ||
            actor.userId !== proof.userId
        )
            throw new Error('Hosted execution is unavailable');
        proof.assertCurrent(run.projectId);
        const project = getProject(this.store.db, run.projectId);
        const chat = getChat(this.store.db, run.chatId);
        if (!project || !chat || chat.projectId !== run.projectId) throw new Error('Hosted execution is unavailable');
        const cwd = workingFolder(project, chat, getRunWork(this.store.db, runId).cwd);
        const registered = registeredPlaceForPath(this.store, run.projectId, cwd);
        if (!registered) throw new Error('Hosted execution place is unavailable');
        const resolved = resolvePlace(this.store, project, registered.folderId, registered.workspaceId, actor);
        return {
            run,
            place: { folderId: registered.folderId, workspaceId: registered.workspaceId },
            identity: JSON.stringify([
                run.chatId,
                run.projectId,
                cwd,
                resolved.path,
                registered.folderId,
                registered.workspaceId,
            ]),
        };
    }

    /** Only newly launched turns stage a source; rollback drops installation. */
    stage(runId: string, actor?: ActorContext): void {
        const authority = actor && authenticatedWorkerAuthority(actor);
        const negotiated = !!authority?.clientId && typeof authority.acquireExecutionGrant === 'function';
        let selected: ReturnType<HostedExecutions['facts']> | undefined;
        try {
            if (actor && authority) selected = this.facts(runId, actor, authority);
        } catch {
            /* Ineligible source */
        }
        const expected = selected;
        this.store.afterCommit(() => {
            this.invalidate(runId);
            this.required.delete(runId);
            this.staged.add(runId);
            if (this.options.captureCloudGrant && negotiated) {
                const run = getRun(this.store.db, runId);
                if (run?.chatId && !isTerminalRunStatus(run.status)) this.required.set(runId, run.chatId);
            }
            if (!actor || !authority || !expected) return;
            try {
                const current = this.facts(runId, actor, authority);
                if (current.identity !== expected.identity) return;
                const abort = new AbortController();
                const capturedActor: ActorContext = Object.freeze({
                    ...actor,
                    workerScope:
                        actor.workerScope &&
                        Object.freeze({
                            ...actor.workerScope,
                            spaceIds: new Set(actor.workerScope.spaceIds),
                        }),
                });
                // Preserve the authenticated capability on this server-created snapshot, never on copied input fields.
                registerAuthenticatedWorkerAuthority(capturedActor, authority);
                const binding: HostedExecution = Object.freeze({
                    executionId: randomUUID(),
                    owner: Object.freeze({ runId, chatId: current.run.chatId! }),
                    projectId: current.run.projectId,
                    daemonId: this.daemonId,
                    actor: capturedActor,
                    place: Object.freeze(current.place),
                    enrollmentId: authority.enrollmentId,
                    lifetime: abort.signal,
                });
                const entry: Entry = { binding, authority, identity: current.identity, abort };
                this.entries.set(runId, entry);
                if (this.options.captureCloudGrant && negotiated) {
                    entry.grant = new SharedHostedGrant(() => authority.acquireExecutionGrant!(binding.projectId));
                    void entry.grant.ready.then(
                        grant => {
                            if (this.entries.get(runId) !== entry) return;
                            try {
                                grant.assertCurrent();
                            } catch {
                                this.invalidate(runId);
                                return;
                            }
                            const stop = grant.subscribe(() => {
                                if (this.entries.get(runId) === entry) this.invalidate(runId);
                            });
                            const prior = entry.unsubscribe;
                            entry.unsubscribe = () => {
                                prior?.();
                                stop();
                            };
                        },
                        () => {
                            if (this.entries.get(runId) === entry) this.invalidate(runId);
                        }
                    );
                }
                const unsubscribe = authority.subscribe(binding.projectId, () => {
                    if (this.entries.get(runId) === entry) this.invalidate(runId);
                });
                if (this.entries.get(runId) === entry) entry.unsubscribe = unsubscribe;
                else unsubscribe();
            } catch {
                this.invalidate(runId);
            }
        });
    }

    /** A launch consumes its source once; unstaged background launches cannot inherit it. */
    begin(runId: string): void {
        if (!this.staged.delete(runId)) this.invalidate(runId);
        else {
            const entry = this.entries.get(runId);
            if (entry) this.read(entry.binding.owner);
        }
    }
    read(owner: BrowserOwner): HostedExecution | undefined {
        const entry = this.entries.get(owner.runId);
        if (!entry || entry.binding.owner.chatId !== owner.chatId) return;
        try {
            if (this.facts(owner.runId, entry.binding.actor, entry.authority).identity !== entry.identity)
                throw new Error('Hosted execution changed');
            return entry.binding;
        } catch {
            this.invalidate(owner.runId);
            return;
        }
    }
    async verify(binding: HostedExecution, signal: AbortSignal): Promise<void> {
        this.assertCurrent(binding, signal);
        const entry = this.entries.get(binding.owner.runId)!;
        if (!this.options.captureCloudGrant) return;
        if (!entry.grant) throw new Error('Hosted execution grant is unavailable');
        const grant = await entry.grant.ready;
        this.assertCurrent(binding, signal);
        await grant.verify(signal);
        this.assertCurrent(binding, signal);
        grant.assertCurrent();
    }
    /** Retains an already initiated grant; never mints through a captured actor later. */
    async retainPresentation(binding: HostedExecution, signal: AbortSignal) {
        this.assertCurrent(binding, signal);
        const entry = this.entries.get(binding.owner.runId)!;
        if (!entry.grant) throw new Error('Hosted execution grant is unavailable');
        const retained = entry.grant.retain();
        try {
            const grant = await retained.ready;
            this.assertCurrent(binding, signal);
            grant.assertCurrent();
            return { grant, release: retained.release };
        } catch (error) {
            retained.release();
            throw error;
        }
    }
    hostedRequired(owner: BrowserOwner): boolean {
        return this.required.get(owner.runId) === owner.chatId;
    }
    currentExecution(owner: BrowserOwner): string | undefined {
        return this.read(owner)?.executionId;
    }
    assertCurrent(binding: HostedExecution, signal: AbortSignal): void {
        signal.throwIfAborted();
        if (this.read(binding.owner) !== binding || binding.lifetime.aborted)
            throw new Error('Hosted execution changed');
    }
    invalidate(runId: string): void {
        const entry = this.entries.get(runId);
        this.entries.delete(runId);
        entry?.unsubscribe?.();
        entry?.abort.abort();
        entry?.grant?.releaseExecution();
    }
    stop(): void {
        this.unsubscribeStore();
        for (const id of this.entries.keys()) this.invalidate(id);
        this.staged.clear();
        this.required.clear();
    }
}
