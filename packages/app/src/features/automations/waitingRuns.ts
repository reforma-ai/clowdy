import { AUTOMATIONS_POLL_MS } from '@clowdy/protocol';
import { makeAutoObservable, observable, runInAction, when } from 'mobx';

import { enrolledDaemonId } from '../../bridge/daemons';
import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { isConnected } from '../backends/backendsView';
import { errorOf, failureOf } from './automationsApi';

import type {
    AutomationWaitingItem,
    AutomationWaitingList,
    AutomationWaitingRevision,
    ProjectId,
} from '@clowdy/protocol';
import type { BackendMethod } from '../../bridge/backends';
import type { RootStore } from '../../stores';
import type { Backends } from '../backends/backendsStore';

/** A desktop window out of sight still tells about a new question, and needs no more than that. */
const HIDDEN_POLL_MS = 30_000;
/** A backend that is older than the list may be updated while the app runs. */
const MISSING_POLL_MS = 10 * 60_000;

export interface WaitingRun extends AutomationWaitingItem {
    connectionId: string;
}

interface Account extends AutomationWaitingList {
    userId: string;
}

/** What a row is about. The same run that asks again, or fails again, is news. */
export const newsKey = ({ run, kind, since }: AutomationWaitingItem) => `${run.id}:${kind}:${since}`;

/** The runs that wait for this person, in every Space of their accounts. Cloud has them, so no device is needed. */
export class WaitingRuns {
    readonly #accounts = observable.map<string, Account>({}, { deep: false });
    readonly #missingUntil = new Map<string, number>();
    /** Grows with every change made here, so that an older answer does not bring a row back. */
    #acted = 0;
    #isAsking = false;

    constructor(
        private readonly backends: Pick<Backends, 'connections' | 'connected' | 'request'>,
        /** Hears of the rows that came together while the app was open. */
        private readonly onNews: (runs: WaitingRun[]) => void = () => {}
    ) {
        makeAutoObservable<WaitingRuns, 'backends' | 'onNews'>(this, { backends: false, onNews: false });
    }

    /** The longest wait first. */
    get items(): WaitingRun[] {
        return this.#current
            .flatMap(({ connection, account }) => account.items.map(item => ({ ...item, connectionId: connection.id })))
            .sort((a, b) => a.since - b.since);
    }

    /** Also those beyond what the list carries. */
    get count(): number {
        return this.#current.reduce((sum, { account }) => sum + account.count, 0);
    }

    /** A connection that is away for a moment keeps its rows. One that belongs to somebody else now has none. */
    get #current() {
        return this.backends.connections.flatMap(connection => {
            const account = this.#accounts.get(connection.id);
            return account && account.userId === connection.user?.id ? [{ connection, account }] : [];
        });
    }

    /** Keeps the list current. Returns the way to stop. */
    watch(): () => void {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let isStopped = false;
        const isHidden = () => document.visibilityState === 'hidden';
        const turn = async () => {
            clearTimeout(timer);
            if (!isHidden() || window.desktop) await this.ask();
            clearTimeout(timer);
            if (!isStopped) timer = setTimeout(turn, isHidden() ? HIDDEN_POLL_MS : AUTOMATIONS_POLL_MS);
        };
        const onVisible = () => {
            if (!isHidden()) void turn();
        };
        document.addEventListener('visibilitychange', onVisible);
        void turn();
        return () => {
            isStopped = true;
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', onVisible);
        };
    }

    async ask(): Promise<void> {
        if (this.#isAsking) return;
        this.#isAsking = true;
        try {
            await Promise.all(
                this.backends.connected.flatMap(({ id, user }) => (user ? [this.#askAccount(id, user.id)] : []))
            );
        } finally {
            this.#isAsking = false;
        }
    }

    async #askAccount(connectionId: string, userId: string): Promise<void> {
        const known = this.#accounts.get(connectionId);
        const before = known?.userId === userId ? known : undefined;
        if ((this.#missingUntil.get(connectionId) ?? 0) > Date.now()) return;
        const acted = this.#acted;
        try {
            if (before) {
                const { revision } = await this.#request<AutomationWaitingRevision>(connectionId, 'GET', '/revision');
                if (revision === before.revision) return;
            }
            const list = await this.#request<AutomationWaitingList>(connectionId, 'GET', '');
            if (acted === this.#acted) this.#show(connectionId, { ...list, userId }, before);
        } catch (error) {
            // Away: what was read before still holds, and the next turn asks again.
            if (failureOf(error).kind === 'no_access')
                this.#missingUntil.set(connectionId, Date.now() + MISSING_POLL_MS);
        }
    }

    #show(connectionId: string, account: Account, before: Account | undefined): void {
        runInAction(() => this.#accounts.set(connectionId, account));
        if (!before) return;
        const left = new Set(account.items.map(({ run }) => run.id));
        for (const { run } of before.items)
            if (!left.has(run.id)) removeRunNotification(connectionId, run.id, run.device.machineId);
        const known = new Set(before.items.map(newsKey));
        const news = this.items.filter(item => item.connectionId === connectionId && !known.has(newsKey(item)));
        if (news.length > 0) this.onNews(news);
    }

    /** Takes a failed run off the person's own list. Throws when Cloud did not. */
    async dismiss({ connectionId, run }: WaitingRun): Promise<void> {
        const answer = await this.#request<AutomationWaitingRevision>(
            connectionId,
            'POST',
            `/${encodeURIComponent(run.id)}/dismiss`
        );
        const account = this.#accounts.get(connectionId);
        if (!account) return;
        this.#acted++;
        // The revision of the rows that are left is known with the next read.
        const next = {
            ...account,
            revision: '',
            count: answer.count,
            items: account.items.filter(item => item.run.id !== run.id),
        };
        this.#show(connectionId, next, account);
    }

    async #request<T>(connectionId: string, method: BackendMethod, route: string): Promise<T> {
        try {
            return await this.backends.request<T>(connectionId, method, `/v1/automations/waiting${route}`);
        } catch (error) {
            throw errorOf(error);
        }
    }
}

/** A phone may still show the push of a run that was opened or needs nobody any more. */
export function removeRunNotification(connectionId: string, runId: string, machineId: string): void {
    void getMobilePlatformHooks()
        .notifications?.remove?.({ chatId: runId, daemonId: enrolledDaemonId(connectionId, machineId) })
        .catch(() => undefined);
}

/** The Space of a run as the window lists it. A push names no account, so all of them are asked. */
export function projectOfSpace(root: RootStore, spaceId: string): ProjectId | undefined {
    for (const { backendId } of root.backends?.connections ?? []) {
        const projectId = backendId && root.uiProjectIdOfSpace({ backendId, spaceId });
        if (projectId) return projectId;
    }
    return undefined;
}

/** Every account that is signed in has told its Spaces. */
function areSpacesRead({ backends }: RootStore): boolean {
    const accounts = backends?.connections.filter(({ status }) => status !== 'signedOut') ?? [];
    return (
        accounts.length > 0 &&
        accounts.every(connection => {
            const directory = backends!.directories.get(connection.id);
            return isConnected(connection) && directory && !directory.cached && !directory.error;
        })
    );
}

/**
 * Opens a run in its Space. A push can start the app before the person is signed in and the Spaces are read, so it waits for them. Returns the way to give up, and `onGone`
 * hears that the person has no such Space.
 */
export function openRun(
    root: RootStore,
    { spaceId, runId }: { spaceId: string; runId: string },
    { onOpen, onGone }: { onOpen?: (projectId: ProjectId) => void; onGone?: () => void } = {}
): () => void {
    let isGivenUp = false;
    const open = (): boolean => {
        const projectId = projectOfSpace(root, spaceId);
        if (!projectId) return false;
        root.selectProject(projectId, {
            after: () => {
                root.ui.closeSettings();
                root.ui.forProject(projectId).openAutomations({ page: 'run', runId });
                onOpen?.(projectId);
            },
        });
        return true;
    };
    const stop = when(
        () => root.phase === 'ready' && (projectOfSpace(root, spaceId) !== undefined || areSpacesRead(root)),
        async () => {
            if (open()) return;
            // The Space can be newer than what was read.
            await Promise.all(root.backends!.connected.map(connection => root.backends!.refreshDirectory(connection)));
            if (!isGivenUp && !open()) onGone?.();
        }
    );
    return () => {
        isGivenUp = true;
        stop();
    };
}
