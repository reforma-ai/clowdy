import { randomUUID } from 'node:crypto';

import { getProject } from '../db/projects';
import { resolvePlace } from '../domain/places';
import { unavailable } from '../errors';

import type { HostedBrowserTarget, HostedBrowserTargetReply, HostedBrowserTargetRequest } from '@clowdy/protocol';
import type { ActorContext } from '../actor';
import type { Store } from '../store';
import type { HostedBrowser, HostedSessionScope } from './hosted';
import type { HostedExecution } from './hostedExecution';
import type { HostedSelectedTarget } from './hostedRuntime';

type Place = HostedBrowserTargetRequest['place'];
/** Supplied by the authenticated backend authority boundary, never by request JSON. */
export interface HostedPresentationAuthority {
    readonly originClientId: string;
    readonly authorityId: string;
    readonly backendId: string;
    readonly userId: string;
    readonly machineId: string;
    readonly enrollmentId: string;
    /** Independent of HTTP, viewer and execution lifetimes; loss ends every bound session. */
    readonly lifetime: AbortSignal;
    check(signal: AbortSignal): Promise<void>;
    assertCurrent(): void;
    release?(): void;
}
export interface HostedTargetsOptions {
    store: Store;
    hosted: Pick<HostedBrowser, 'openScoped' | 'inspectAgentTarget'>;
    authority: {
        /** Private authenticated identity only; never acquires a grant. */
        actorIdentity?(actor: ActorContext, projectId: string): string;
        forActor(actor: ActorContext, projectId: string, signal: AbortSignal): Promise<HostedPresentationAuthority>;
        forExecution(execution: HostedExecution, signal: AbortSignal): Promise<HostedPresentationAuthority>;
    };
}
interface Scope extends HostedSessionScope {
    readonly identity: string;
    readonly projectId: string;
    readonly place: Readonly<Place>;
    readonly slot: string;
}
interface Session {
    scope: Scope;
    target: HostedBrowserTarget;
}

/** Selection references only. Authority issuance and revocation belong to the injected backend boundary. */
export class HostedBrowserTargets {
    private readonly sessions = new Map<string, Session>();
    private readonly selections = new Map<string, { sessionId: string; tabId: string; generation: string }>();
    private readonly runs = new Map<string, Session>();
    constructor(private readonly options: HostedTargetsOptions) {}

    private snapshot(value: HostedPresentationAuthority): HostedPresentationAuthority {
        const { originClientId, authorityId, backendId, userId, machineId, enrollmentId, lifetime } = value;
        if (
            ![originClientId, authorityId, backendId, userId, machineId, enrollmentId].every(
                v => typeof v === 'string' && v
            )
        )
            throw unavailable('Browser presentation authority is unavailable');
        if (!lifetime || typeof value.check !== 'function' || typeof value.assertCurrent !== 'function')
            throw unavailable('Browser presentation authority is unavailable');
        return Object.freeze({
            originClientId,
            authorityId,
            backendId,
            userId,
            machineId,
            enrollmentId,
            lifetime,
            check: value.check.bind(value),
            assertCurrent: value.assertCurrent.bind(value),
            release: value.release?.bind(value),
        });
    }

    private identity(authority: HostedPresentationAuthority): string {
        return JSON.stringify([
            authority.originClientId,
            authority.authorityId,
            authority.backendId,
            authority.userId,
            authority.machineId,
            authority.enrollmentId,
        ]);
    }

    private placeIdentity(actor: ActorContext, projectId: string, place: Place): string {
        const project = getProject(this.options.store.db, projectId);
        if (!project) throw unavailable('Browser place is unavailable');
        const current = resolvePlace(this.options.store, project, place.folderId, place.workspaceId, actor);
        return JSON.stringify([projectId, place.folderId, place.workspaceId, current.folder.path, current.path]);
    }

    private async scope(
        actor: ActorContext,
        projectId: string,
        place: Place,
        authority: HostedPresentationAuthority,
        signal: AbortSignal
    ): Promise<Scope> {
        const releaseAuthority = authority.release?.bind(authority);
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            releaseAuthority?.();
        };
        try {
            place = Object.freeze({ ...place });
            authority = this.snapshot(authority);
            const identity = this.identity(authority);
            const expectedPlace = this.placeIdentity(actor, projectId, place);
            const closed = new AbortController();
            const lifetime = AbortSignal.any([authority.lifetime, closed.signal]);
            const assertCurrent = () => {
                lifetime.throwIfAborted();
                authority.lifetime.throwIfAborted();
                authority.assertCurrent();
                if (this.placeIdentity(actor, projectId, place) !== expectedPlace)
                    throw unavailable('Browser place changed');
            };
            const check = async (operation: AbortSignal) => {
                operation.throwIfAborted();
                assertCurrent();
                await authority.check(operation);
                assertCurrent();
                operation.throwIfAborted();
            };
            await check(signal);
            return Object.freeze({
                identity,
                projectId,
                place,
                slot: JSON.stringify([identity, expectedPlace]),
                lifetime,
                assertCurrent,
                closed: () => {
                    closed.abort();
                    release();
                },
                authorize: async (currentActor: ActorContext, operation: AbortSignal) => {
                    assertCurrent();
                    if (this.options.authority.actorIdentity) {
                        if (this.options.authority.actorIdentity(currentActor, projectId) !== identity)
                            throw unavailable('Browser presentation scope changed');
                        await check(operation);
                        return;
                    }
                    const current = this.snapshot(
                        await this.options.authority.forActor(currentActor, projectId, operation)
                    );
                    try {
                        if (this.identity(current) !== identity)
                            throw unavailable('Browser presentation scope changed');
                        await current.check(operation);
                        current.assertCurrent();
                        current.lifetime.throwIfAborted();
                        await check(operation);
                    } finally {
                        current.release?.();
                    }
                },
            });
        } catch (error) {
            release();
            throw error;
        }
    }

    private remember(session: Session): void {
        const key = JSON.stringify([session.scope.projectId, session.target.sessionId]);
        if (this.sessions.has(key)) throw unavailable('Browser session already has scope');
        this.sessions.set(key, session);
        session.scope.lifetime.addEventListener(
            'abort',
            () => {
                this.sessions.delete(key);
                for (const [slot, selected] of this.selections) {
                    if (selected.sessionId === session.target.sessionId) this.selections.delete(slot);
                }
                for (const [run, target] of this.runs) if (target === session) this.runs.delete(run);
            },
            { once: true }
        );
        session.scope.lifetime.throwIfAborted();
    }

    private find(projectId: string, sessionId: string, scope: Scope): Session {
        const session = this.sessions.get(JSON.stringify([projectId, sessionId]));
        if (!session || session.scope.slot !== scope.slot) throw unavailable('Browser target is unavailable');
        session.scope.assertCurrent();
        return session;
    }

    async request(
        actor: ActorContext,
        projectId: string,
        request: HostedBrowserTargetRequest,
        signal: AbortSignal
    ): Promise<HostedBrowserTargetReply> {
        request = { ...request, place: { ...request.place } };
        let scope: Scope;
        if (request.action === 'open-manual') {
            scope = await this.scope(
                actor,
                projectId,
                request.place,
                await this.options.authority.forActor(actor, projectId, signal),
                signal
            );
        } else {
            const existing =
                request.action === 'select'
                    ? this.sessions.get(JSON.stringify([projectId, request.sessionId]))
                    : this.runs.get(JSON.stringify([projectId, request.runId, request.tabId]));
            if (
                !existing ||
                existing.scope.place.folderId !== request.place.folderId ||
                existing.scope.place.workspaceId !== request.place.workspaceId
            )
                throw unavailable('Browser target is unavailable');
            scope = existing.scope;
            await scope.authorize(actor, signal);
        }
        if (request.action === 'open-manual') {
            try {
                const target = await this.options.hosted.openScoped(
                    actor,
                    projectId,
                    request.sessionId,
                    request.url,
                    scope,
                    signal
                );
                await scope.authorize(actor, signal);
                scope.assertCurrent();
                const advertised = {
                    ...target,
                    keyboard: true as const,
                    pointer: true as const,
                    inputWindow: 4 as const,
                };
                this.remember({ scope, target: advertised });
                return { target: advertised };
            } catch (error) {
                scope.closed?.();
                throw error;
            }
        }
        const session =
            request.action === 'select'
                ? this.find(projectId, request.sessionId, scope)
                : this.runs.get(JSON.stringify([projectId, request.runId, request.tabId]));
        if (!session || session.scope.slot !== scope.slot || session.target.tabId !== request.tabId)
            throw unavailable('Browser target is unavailable');
        const live = await this.options.hosted.inspectAgentTarget(actor, projectId, session.target.sessionId, signal);
        await scope.authorize(actor, signal);
        session.scope.assertCurrent();
        if (live.tabId !== session.target.tabId) throw unavailable('Browser target changed');
        if (request.action === 'select') {
            const generation = randomUUID();
            this.selections.set(scope.slot, { sessionId: live.sessionId, tabId: live.tabId, generation });
            return { generation };
        }
        return { target: { ...live, keyboard: true, pointer: true, inputWindow: 4 } };
    }

    async presentation(execution: HostedExecution, signal: AbortSignal): Promise<HostedSessionScope> {
        return this.scope(
            execution.actor,
            execution.projectId,
            execution.place,
            await this.options.authority.forExecution(execution, signal),
            signal
        );
    }

    async resolveSelected(execution: HostedExecution, signal: AbortSignal): Promise<HostedSelectedTarget | undefined> {
        let scope: Scope;
        if (this.options.authority.actorIdentity) {
            const identity = this.options.authority.actorIdentity(execution.actor, execution.projectId);
            const candidates = [...this.sessions.values()].filter(
                ({ scope }) =>
                    scope.identity === identity &&
                    scope.projectId === execution.projectId &&
                    scope.place.folderId === execution.place.folderId &&
                    scope.place.workspaceId === execution.place.workspaceId &&
                    this.selections.has(scope.slot)
            );
            if (!candidates.length) return;
            scope = candidates[0].scope;
            await scope.authorize(execution.actor, signal);
        } else scope = (await this.presentation(execution, signal)) as Scope;
        const selected = this.selections.get(scope.slot);
        if (!selected) return;
        const session = this.find(execution.projectId, selected.sessionId, scope);
        const live = await this.options.hosted.inspectAgentTarget(
            execution.actor,
            execution.projectId,
            selected.sessionId,
            signal
        );
        await scope.authorize(execution.actor, signal);
        session.scope.assertCurrent();
        if (live.tabId !== selected.tabId || this.selections.get(scope.slot) !== selected)
            throw unavailable('Browser selected target changed');
        // Later passive selection changes affect future adoption only, never this already captured target.
        return {
            ...live,
            generation: selected.generation,
            lifetime: session.scope.lifetime,
            assertCurrent: session.scope.assertCurrent,
            assertSelected: () => {
                session.scope.assertCurrent();
                if (this.selections.get(scope.slot) !== selected) throw unavailable('Browser selected target changed');
            },
        };
    }

    recordRun(execution: HostedExecution, target: HostedBrowserTarget, presentation?: HostedSessionScope): void {
        let session = this.sessions.get(JSON.stringify([execution.projectId, target.sessionId]));
        const scope = (presentation ?? session?.scope) as Scope | undefined;
        if (!scope || scope.projectId !== execution.projectId || !scope.slot)
            throw unavailable('Browser scope is unavailable');
        scope.assertCurrent();
        if (!session) {
            session = { scope, target: Object.freeze({ ...target }) };
            this.remember(session);
        } else if (session.scope.slot !== scope.slot || session.target.tabId !== target.tabId) {
            throw unavailable('Browser scope changed');
        }
        this.runs.set(JSON.stringify([execution.projectId, execution.owner.runId, target.tabId]), session);
    }
}
