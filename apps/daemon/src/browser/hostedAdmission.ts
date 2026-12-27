import { isTerminalRunStatus } from '@clowdy/protocol';

import { getRunOwner } from '../actor';
import { getChat } from '../db/chats';
import { getProject } from '../db/projects';
import { getRun, getRunWork } from '../db/runs';
import { registeredPlaceForPath, resolvePlace, workingFolder } from '../domain/places';

import type { BrowserResult } from '@clowdy/protocol';
import type { ActorContext } from '../actor';
import type { Store } from '../store';
import type { BrowserOwner } from './broker';

export type HostedAdmissionIntent = { kind: 'create'; url: string } | { kind: 'attach-selected' };
interface RoutedAdmission {
    kind: 'routed';
    check(signal: AbortSignal): Promise<void>;
}
export interface HostedAdmissionOpening {
    leaseId: string;
    actionId: string;
    result: BrowserResult;
    release(): void;
}
/** Internal binding captured at authenticated run creation, never reconstructed from viewer arguments. */
export interface HostedAdmissionTarget {
    kind: 'hosted';
    source: 'worker';
    executionId: string;
    authorityGeneration: string;
    owner: BrowserOwner;
    projectId: string;
    actor: ActorContext;
    daemonId: string;
    place: { folderId: string; workspaceId?: string };
    enrollmentId?: string;
    sessionId?: string;
    tabId?: string;
    url?: string;
    /** Run-owned lifetime, not the originating HTTP request's signal. */
    lifetime: AbortSignal;
    /** Revalidate captured enrollment, membership and exact selection; throw if stale, missing or ambiguous. */
    checkAuthority(signal: AbortSignal): Promise<void>;
    /** Operation signal cancels this call only; the grant must use lifetime. Missing hooks throw unavailable. */
    open(intent: HostedAdmissionIntent, signal: AbortSignal): Promise<HostedAdmissionOpening>;
}
export interface HostedAdmissionRuntime {
    readonly daemonId: string;
    currentExecution(owner: BrowserOwner): string | undefined;
    select(
        owner: BrowserOwner,
        intent: HostedAdmissionIntent,
        signal: AbortSignal
    ): Promise<{ kind: 'native' } | RoutedAdmission | HostedAdmissionTarget>;
}

/** Store checks supplement the captured authority; missing run-owner rows never manufacture an owner actor. */
export class HostedAdmission {
    private readonly modes = new Map<string, 'native' | 'routed' | 'hosted' | 'failed'>();
    constructor(
        private readonly store: Store | undefined,
        private readonly runtime: HostedAdmissionRuntime
    ) {}

    async select(
        owner: BrowserOwner,
        intent: HostedAdmissionIntent,
        signal: AbortSignal
    ): Promise<
        | { kind: 'native' }
        | RoutedAdmission
        | {
              kind: 'hosted';
              url: string;
              check(signal: AbortSignal): Promise<void>;
              open(): Promise<HostedAdmissionOpening>;
          }
    > {
        owner = { ...owner };
        intent = { ...intent };
        signal.throwIfAborted();
        const key = JSON.stringify([owner.runId, owner.chatId, this.runtime.currentExecution(owner)]);
        const mode = this.modes.get(key);
        if (mode === 'failed') throw new Error('Browser admission is unavailable');
        if (mode === 'native') return { kind: 'native' };
        let target: Awaited<ReturnType<HostedAdmissionRuntime['select']>>;
        try {
            target = await this.runtime.select({ ...owner }, { ...intent }, signal);
        } catch (error) {
            this.modes.set(key, 'failed');
            throw error;
        }
        if (mode && target.kind !== mode) throw new Error('Browser admission changed');
        this.modes.set(key, target.kind);
        signal.throwIfAborted();
        if (target.kind !== 'hosted') return target;
        const lifetime = target.lifetime;
        const checkAuthority = target.checkAuthority;
        const openTarget = target.open;
        const validate = (currentSignal: AbortSignal) => {
            currentSignal.throwIfAborted();
            if (target.lifetime !== lifetime || target.checkAuthority !== checkAuthority || target.open !== openTarget)
                throw new Error('Browser admission changed');
            const run = this.store && getRun(this.store.db, owner.runId);
            if (
                !run ||
                run.chatId !== owner.chatId ||
                isTerminalRunStatus(run.status) ||
                target?.kind !== 'hosted' ||
                target.owner.runId !== owner.runId ||
                target.owner.chatId !== owner.chatId ||
                target.projectId !== run.projectId ||
                !target.actor.owner ||
                getRunOwner(this.store!.db, owner.runId) ||
                !this.runtime.daemonId ||
                target.daemonId !== this.runtime.daemonId ||
                target.executionId !== this.runtime.currentExecution(owner) ||
                !target.executionId ||
                target.source !== 'worker' ||
                !target.authorityGeneration ||
                !target.actor.workerScope ||
                !target.actor.userId ||
                !target.actor.backendId ||
                !target.enrollmentId ||
                target.lifetime.aborted ||
                target.actor.backendId !== target.actor.workerScope?.backendId ||
                !target.actor.workerScope?.machineId ||
                (intent.kind === 'attach-selected' && (!target.sessionId || !target.tabId || !target.url))
            )
                throw new Error('Browser admission is unavailable');
            const project = getProject(this.store!.db, run.projectId);
            const chat = getChat(this.store!.db, owner.chatId);
            if (!project || !chat) throw new Error('Browser admission is unavailable');
            const cwd = workingFolder(project, chat, getRunWork(this.store!.db, run.id).cwd);
            const place = registeredPlaceForPath(this.store!, run.projectId, cwd);
            if (!place || place.folderId !== target.place.folderId || place.workspaceId !== target.place.workspaceId)
                throw new Error('Browser admission place changed');
            resolvePlace(this.store!, project, place.folderId, place.workspaceId, target.actor);
            target.lifetime.throwIfAborted();
        };
        const check = async (currentSignal: AbortSignal) => {
            validate(currentSignal);
            await checkAuthority.call(target, AbortSignal.any([currentSignal, lifetime]));
            validate(currentSignal);
        };
        try {
            await check(signal);
        } catch (error) {
            this.modes.set(key, 'failed');
            throw error;
        }
        const url = intent.kind === 'create' ? intent.url : target.url!;
        const parsed = URL.parse(url);
        if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
            throw new Error('Browser admission is unavailable');
        const identity = () =>
            JSON.stringify([
                target.owner,
                target.projectId,
                target.actor,
                target.daemonId,
                target.place,
                target.executionId,
                target.source,
                target.authorityGeneration,
                target.enrollmentId,
                target.sessionId,
                target.tabId,
                target.url,
                [...(target.actor.workerScope?.spaceIds ?? [])].sort(),
            ]);
        const selected = identity();
        let held: HostedAdmissionOpening | undefined;
        const current = async (currentSignal: AbortSignal) => {
            try {
                await check(currentSignal);
                validate(currentSignal);
                if (identity() !== selected) throw new Error('Browser admission changed');
            } catch (error) {
                held?.release();
                throw error;
            }
        };
        return {
            kind: 'hosted',
            url,
            check: current,
            open: async () => {
                await check(signal);
                if (identity() !== selected) throw new Error('Browser admission changed');
                const abort = () => held?.release();
                lifetime.addEventListener('abort', abort, { once: true });
                let opened: HostedAdmissionOpening;
                try {
                    opened = await openTarget.call(target, { ...intent }, signal);
                } catch (error) {
                    lifetime.removeEventListener('abort', abort);
                    throw error;
                }
                held = {
                    ...opened,
                    release: () => {
                        lifetime.removeEventListener('abort', abort);
                        opened.release();
                    },
                };
                if (target.lifetime.aborted) held.release();
                try {
                    await check(signal);
                    if (
                        identity() !== selected ||
                        (intent.kind === 'attach-selected' &&
                            (opened.result.tabId !== target.tabId || opened.result.url !== target.url))
                    )
                        throw new Error('Browser selected tab changed');
                    return held;
                } catch (error) {
                    held.release();
                    throw error;
                }
            },
        };
    }
}
