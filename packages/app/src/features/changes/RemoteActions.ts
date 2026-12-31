import * as m from '@clowdy/i18n/messages';
import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, observable, runInAction } from 'mobx';

import { type Transport, TransportError } from '../../daemon/transport';
import { displayError } from '../../shared/i18nDaemon';
import { refreshFolderGit } from '../openWith';
import { type RemoteActionId, remoteNotice, syncBlock } from './changesActions';
import { forgeWords } from './forgeWords';
import { type AutoSyncTransport, gitAutoSyncOf } from './gitAutoSync';
import { type PlaceFacts, placeRef } from './gitFacts';
import { enqueueRepoAction } from './repoQueue';

import type { GitRemoteResult, GitSyncProgress, GitSyncResult, GitSyncTarget } from '@clowdy/protocol';
import type { IObservableValue } from 'mobx';

/** What the actions ask of the transport. */
export type RemoteTransport = Pick<
    Transport,
    'fetchGit' | 'pullGit' | 'pushGit' | 'syncGit' | 'updateGit' | 'abortGit'
> &
    AutoSyncTransport;

/** How long a conflict notice stays under the button. A failure stays until the person acts again. */
export const NOTICE_MS = 6000;

/** What git or the daemon said when an action could not be done: git's own line as the daemon gave it, and a hint beside it when it has one. */
export interface RemoteFailure {
    action: RemoteActionId;
    message: string;
    hint?: string;
    syncBranch?: string;
    details?: unknown;
}

type Outcome<T> = { ok: true; result: T } | { ok: false; failure: RemoteFailure };

/** How an action ended, for a caller that tells it in its own words. */
export type RemoteOutcome = Outcome<GitRemoteResult>;
export type SyncOutcome = Outcome<GitSyncResult>;

type DirectAction = Exclude<RemoteActionId, 'sync' | 'push'>;
type SyncPhase = IObservableValue<GitSyncProgress['phase'] | undefined>;
type PendingRequest =
    | { id: Exclude<DirectAction, 'update'> | 'push'; fetching?: Promise<RemoteOutcome> }
    | { id: 'sync' | 'update'; phase: SyncPhase }
    | { id: 'activity'; label: IObservableValue<string> };

interface SyncOptions {
    report?: boolean;
    onProgress?: (progress: GitSyncProgress) => void;
}

/**
 * The sidebar and commit box share the pending writes of a place. The daemon runs those writes in order.
 * When each request ends, read the place again so the counts and pull request reflect what changed.
 */
export class RemoteActions {
    /** The conflict notice, until it goes. */
    notice: { words: string; tone?: 'warning' } | undefined;
    /** Why the last action failed, until the person acts again. */
    failure: RemoteFailure | undefined;
    #timer: ReturnType<typeof setTimeout> | undefined;
    readonly #requests = observable.array<PendingRequest>([], { deep: false });

    constructor(
        readonly facts: PlaceFacts,
        private readonly transport: RemoteTransport,
        /** Asks for a new round of reads of the place (`GitFacts.refresh`). */
        private readonly refresh: () => void
    ) {
        makeAutoObservable<RemoteActions, 'transport' | 'refresh'>(this, {
            facts: false,
            transport: false,
            refresh: false,
        });
    }

    get #primary(): PendingRequest | undefined {
        const first = this.#requests[0];
        if (first?.id === 'fetch') {
            const next = this.#requests.find(request => request.id !== 'fetch');
            if (next?.id === 'activity') return next;
        }
        return first;
    }

    /** The oldest pending action drives the sync button. */
    get running(): RemoteActionId | undefined {
        const primary = this.#primary;
        return primary && primary.id !== 'activity' ? primary.id : undefined;
    }

    /** Label for an active external repository write (such as a branch merge) when it leads the queue. */
    get activityLabel(): string | undefined {
        const primary = this.#primary;
        return primary?.id === 'activity' ? primary.label.get() : undefined;
    }

    get syncPhase(): GitSyncProgress['phase'] | undefined {
        const primary = this.#primary;
        return primary && 'phase' in primary ? primary.phase.get() : undefined;
    }

    isPending(id: RemoteActionId): boolean {
        return this.#requests.some(request => request.id === id);
    }

    /** A write is pending or the checkout is switching branches. */
    get busy(): boolean {
        return (
            this.#requests.length > 0 ||
            this.facts.switching ||
            this.facts.creatingPullRequest ||
            this.facts.changingBase
        );
    }

    /** Tracks an external repository operation (such as a branch merge) on the shared queue and Sync button. */
    trackActivity(initialLabel: string): { setLabel: (label: string) => void; done: () => void } {
        const label = observable.box(initialLabel);
        const request: PendingRequest = { id: 'activity', label };
        runInAction(() => this.#requests.push(request));
        let finished = false;
        return {
            setLabel: (next: string) => {
                if (!finished) runInAction(() => label.set(next));
            },
            done: () => {
                if (finished) return;
                finished = true;
                runInAction(() => this.#requests.remove(request));
            },
        };
    }

    /** Sends a direct action to the daemon's write queue. */
    run(id: DirectAction, { report = true }: { report?: boolean } = {}): Promise<RemoteOutcome> {
        if (this.facts.switching || this.facts.creatingPullRequest) return Promise.resolve(this.#switching(id));

        if (id === 'update') {
            const { key } = this.facts;
            const phase = observable.box<GitSyncProgress['phase'] | undefined>(undefined);
            return this.#track(
                { id, phase },
                enqueueRepoAction(this.transport, key.projectId, key.folderId, () => this.#update(phase, report))
            );
        }

        if (id === 'fetch') {
            const pending = this.#requests.find(request => request.id === 'fetch');
            if (pending?.id === 'fetch' && pending.fetching) return pending.fetching;
        }

        const { key } = this.facts;
        const place = placeRef(key);
        const request: PendingRequest = { id };
        const runAction = () =>
            this.#perform(
                id,
                () => {
                    switch (id) {
                        case 'fetch':
                            return this.transport.fetchGit(key.projectId, place);
                        case 'pull':
                            return this.transport.pullGit(key.projectId, place);
                        case 'abort':
                            return this.transport.abortGit(key.projectId, place);
                    }
                },
                report
            );
        const outcome = this.#track(
            request,
            id === 'fetch' ? runAction() : enqueueRepoAction(this.transport, key.projectId, key.folderId, runAction)
        );
        if (id === 'fetch') request.fetching = outcome;
        return outcome;
    }

    /** Push only the branch and commit the menu offered, and never queue behind another write. */
    push(
        target: { branch: string; commit: string },
        { report = true }: { report?: boolean } = {}
    ): Promise<RemoteOutcome> {
        if (this.busy) return Promise.resolve(this.#switching('push'));

        const { key } = this.facts;
        return this.#track(
            { id: 'push' },
            enqueueRepoAction(this.transport, key.projectId, key.folderId, () =>
                this.#perform('push', () => this.transport.pushGit(key.projectId, placeRef(key), target), report)
            )
        );
    }

    /** An update that changed the local branch can sync exactly that result. Keep both steps under one UI pending state. */
    async #update(phase: SyncPhase, report: boolean): Promise<RemoteOutcome> {
        const { key, status } = this.facts;
        const place = placeRef(key);
        const autoSync = (await gitAutoSyncOf(this.transport).known()) && syncBlock(status.value) === undefined;
        const outcome = await this.#perform(
            'update',
            () => this.transport.updateGit(key.projectId, place, autoSync),
            report
        );

        if (!autoSync || !outcome.ok || outcome.result.state !== 'done' || !outcome.result.pulled) return outcome;

        const target = outcome.result.updatedHead;
        if (!target) {
            if (report) {
                runInAction(() => {
                    this.failure = { action: 'sync', message: m.desktop_git_updated_sync_verify_failed() };
                });
            }
            return outcome;
        }

        const synced = await this.#perform(
            'sync',
            () =>
                this.transport.syncGit(key.projectId, place, target, progress =>
                    runInAction(() => phase.set(progress.phase))
                ),
            false
        );
        if (report && !synced.ok) {
            const warning = remoteNotice(outcome.result)?.words;
            const hint = [synced.failure.hint, warning].filter(Boolean).join('; ');
            runInAction(() => {
                this.failure = {
                    ...synced.failure,
                    syncBranch: target.branch,
                    message: m.desktop_git_updated_sync_failed({ reason: synced.failure.message }),
                    ...(hint && { hint }),
                };
            });
        }
        if (report && synced.ok) {
            const notice = remoteNotice(outcome.result);
            if (notice) runInAction(() => this.#say(notice));
        }
        return outcome;
    }

    sync(target: GitSyncTarget, { report = true, onProgress }: SyncOptions = {}): Promise<SyncOutcome> {
        if (this.facts.switching || this.facts.creatingPullRequest) return Promise.resolve(this.#switching('sync'));

        const { key } = this.facts;
        const request = {
            id: 'sync' as const,
            phase: observable.box<GitSyncProgress['phase'] | undefined>(undefined),
        };
        return this.#track(
            request,
            enqueueRepoAction(this.transport, key.projectId, key.folderId, () =>
                this.#perform(
                    'sync',
                    () =>
                        this.transport.syncGit(key.projectId, placeRef(key), target, progress => {
                            runInAction(() => request.phase.set(progress.phase));
                            onProgress?.(progress);
                        }),
                    report,
                    target.branch
                )
            )
        );
    }

    #switching(action: RemoteActionId): Extract<RemoteOutcome, { ok: false }> {
        return {
            ok: false,
            failure: {
                action,
                message: this.facts.creatingPullRequest
                    ? m.desktop_git_request_creating({ request: forgeWords(this.facts.provider).request })
                    : m.desktop_workspace_the_branch_is_being_changed_text(),
            },
        };
    }

    #track<T>(request: PendingRequest, outcome: Promise<Outcome<T>>): Promise<Outcome<T>> {
        this.#requests.push(request);
        return outcome.finally(() => {
            runInAction(() => this.#requests.remove(request));
            refreshFolderGit(this.facts.key.projectId, this.facts.key.folderId);
            this.refresh();
        });
    }

    async #perform<T extends GitRemoteResult | GitSyncResult>(
        id: RemoteActionId,
        perform: () => Promise<T>,
        report: boolean,
        syncBranch?: string
    ): Promise<Outcome<T>> {
        runInAction(() => this.#forget());

        try {
            const result = await perform();
            const notice = report ? remoteNotice(result) : undefined;

            if (notice) runInAction(() => this.#say(notice));

            return { ok: true, result };
        } catch (error) {
            const failure: RemoteFailure = {
                action: id,
                message: error instanceof TransportError ? displayError(error) : errorMessage(error),
                details: error instanceof TransportError ? error.details : undefined,
                ...(error instanceof TransportError && error.hint !== undefined && { hint: error.hint }),
            };

            runInAction(() => {
                if (report) this.failure = syncBranch ? { ...failure, syncBranch } : failure;
            });

            return { ok: false, failure };
        }
    }

    /** Clears what the last action said. */
    dismiss(): void {
        this.#forget();
    }

    #say(notice: { words: string; tone?: 'warning' }): void {
        this.notice = notice;
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
            runInAction(() => {
                this.notice = undefined;
            });
        }, NOTICE_MS);
    }

    #forget(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.notice = undefined;
        this.failure = undefined;
    }
}

const kept = new WeakMap<PlaceFacts, RemoteActions>();

/** What the app holds of a place's moves to and from `origin`, made when it is first asked for and kept as long as the place's facts are. */
export function remoteActionsOf(facts: PlaceFacts, transport: RemoteTransport, refresh: () => void): RemoteActions {
    let actions = kept.get(facts);

    if (!actions) {
        actions = new RemoteActions(facts, transport, refresh);
        kept.set(facts, actions);
    }

    return actions;
}
