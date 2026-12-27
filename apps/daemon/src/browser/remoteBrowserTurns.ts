import { randomUUID } from 'node:crypto';
import { BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { authenticatedWorkerAuthority } from '../actor';
import { getProject } from '../db/projects';
import { getRunWork } from '../db/runs';
import { requireChat } from '../domain/chats';
import { registeredPlaceForPath, resolvePlace, workingFolder } from '../domain/places';
import { conflict, unavailable } from '../errors';

import type { RemoteBrowserTurn } from '@clowdy/protocol';
import type { ActorContext } from '../actor';
import type { RemoteBrowserControllerRegistry } from '../backend/worker/remoteBrowserControl';
import type { Store } from '../store';
import type { HostedExecutions, RoutedTurnGrant } from './hostedExecution';

const RESERVATION_TTL_MS = 20_000;
const MAX_RESERVATIONS = 64;

interface Reservation extends RoutedTurnGrant {
    actor: ActorContext;
    turn: RemoteBrowserTurn;
    timer: ReturnType<typeof setTimeout>;
}

/** Joins an authenticated Desktop reservation to a separately authenticated direct command. */
export class RemoteBrowserTurns {
    private readonly reservations = new Map<string, Reservation>();
    private acquiring = 0;
    private stopped = false;

    constructor(
        private readonly store: Store,
        private readonly controllers: RemoteBrowserControllerRegistry,
        private readonly executions: HostedExecutions
    ) {}

    async reserve(actor: ActorContext, turn: RemoteBrowserTurn, signal: AbortSignal): Promise<string> {
        signal.throwIfAborted();
        const authority = authenticatedWorkerAuthority(actor);
        if (!actor.owner || !authority?.clientId || !authority.acquireExecutionGrant)
            throw unavailable('Authenticated Desktop authority is required');
        if (this.stopped || this.reservations.size + this.acquiring >= MAX_RESERVATIONS)
            throw unavailable('Remote browser admission is unavailable');
        const chat = requireChat(this.store, turn.chatId, actor);
        const project = getProject(this.store.db, chat.projectId);
        if (!project) throw conflict('Browser project changed');
        const work = chat.orchestratorRunId ? getRunWork(this.store.db, chat.orchestratorRunId).cwd : undefined;
        const registered = registeredPlaceForPath(this.store, project.id, workingFolder(project, chat, work));
        if (!registered) throw conflict('Browser place changed');
        const { folderId, workspaceId } = registered;
        const { path } = resolvePlace(this.store, project, folderId, workspaceId, actor);

        const scope = {
            backendId: authority.backendId,
            userId: authority.userId,
            clientId: authority.clientId,
            machineId: authority.machineId,
            enrollmentId: authority.enrollmentId,
        };
        const controller = this.controllers.get(scope);
        if (controller?.hello?.version !== BROWSER_CONTRACT_VERSION || !controller.hello.actions.includes('open'))
            throw unavailable('Browser controller is unavailable');
        const lifetime = AbortSignal.any([signal, controller.signal]);
        this.acquiring++;
        try {
            const grant = await authority.acquireExecutionGrant(project.id, { signal: lifetime });
            try {
                lifetime.throwIfAborted();
                if (
                    this.stopped ||
                    grant.projectId !== project.id ||
                    this.controllers.resolveForGrant(grant) !== controller
                )
                    throw unavailable('Browser controller is unavailable');
                grant.assertCurrent();
                const admissionId = randomUUID();
                const timer = setTimeout(() => {
                    this.reservations.delete(admissionId);
                    grant.release();
                }, RESERVATION_TTL_MS);
                timer.unref?.();
                this.reservations.set(admissionId, {
                    actor,
                    turn: { ...turn },
                    grant,
                    controller,
                    place: { folderId, workspaceId },
                    path,
                    expiresAt: performance.now() + RESERVATION_TTL_MS,
                    timer,
                });
                return admissionId;
            } catch (error) {
                grant.release();
                throw error;
            }
        } finally {
            this.acquiring--;
        }
    }

    /** Called inside the command transaction only when it starts a turn. */
    stage(command: RemoteBrowserTurn, admissionId: string, runId: string): void {
        const entry = this.reservations.get(admissionId);
        if (
            !entry ||
            entry.turn.type !== command.type ||
            entry.turn.requestId !== command.requestId ||
            entry.turn.chatId !== command.chatId ||
            ('itemId' in command && (!('itemId' in entry.turn) || entry.turn.itemId !== command.itemId))
        ) {
            this.executions.stage(runId, undefined, null);
            return;
        }
        // Reserve the receipt inside the transaction. Rollback gives the retry the same receipt.
        this.reservations.delete(admissionId);
        this.store.afterRollback(() => this.reservations.set(admissionId, entry));
        this.store.afterCommit(() => clearTimeout(entry.timer));
        this.executions.stage(runId, entry.actor, entry);
    }

    stop(): void {
        this.stopped = true;
        for (const entry of this.reservations.values()) {
            clearTimeout(entry.timer);
            entry.grant.release();
        }
        this.reservations.clear();
    }
}
