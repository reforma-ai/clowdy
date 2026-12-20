import { makeAutoObservable, runInAction } from 'mobx';

import { displayError } from '../shared/i18nDaemon';

import type { GitLabSetup } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/**
 * What Settings > Source control > GitLab shows, as the daemon says it (`GET /v1/gitlab`): whether `glab` is on the machine the daemon runs on, the GitLab hosts and who `glab` is signed in as on
 * each, the install and the sign-in that run. Nothing is read until something asks (`refresh`: the page, the Changes tab's GitLab card, the Publish dialog); after that the daemon's
 * `gitlab.changed` makes it read again (`changed`), also while the page is closed, so an install left running ends with its toast. The answer is the daemon's alone: the app keeps no login.
 */
export class GitLabStore {
    /** The last answer. It stays while a later read fails or runs. */
    setup: GitLabSetup | undefined = undefined;
    /** `idle` until the first ask; `failed` when the last read failed (`setup` then keeps what was known). */
    status: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
    errorData: unknown = '';
    get error(): string {
        return displayError(this.errorData);
    }
    set error(value: unknown) {
        this.errorData = value;
    }
    #seq = 0;
    #inflight: Promise<void> | undefined;
    #scheduled = false;

    constructor(private readonly transport: Transport) {
        makeAutoObservable<GitLabStore, 'transport'>(this, { transport: false });
    }

    /** Reads again. The newest request wins, so a slow answer never replaces a newer one, and the promise ends only when the newest has. Never rejects: a failure is `status` and `error`. */
    async refresh(): Promise<void> {
        const fetched = this.#fetch(++this.#seq);
        let waited = fetched;

        this.#inflight = fetched;

        if (this.status === 'idle') this.status = 'loading';

        await fetched;

        while (this.#inflight !== waited) {
            waited = this.#inflight!;
            await waited;
        }
    }

    async #fetch(request: number): Promise<void> {
        try {
            const setup = await this.transport.getGitLabSetup();

            if (request !== this.#seq) return;

            runInAction(() => {
                this.setup = setup;
                this.status = 'ready';
                this.error = '';
            });
        } catch (error) {
            if (request !== this.#seq) return;

            runInAction(() => {
                this.status = 'failed';
                this.error = error;
            });
        }
    }

    /** The daemon says something changed: read again once, whatever the number of events, but only if the page ever asked. */
    changed(): void {
        if (this.status === 'idle' || this.#scheduled) return;

        this.#scheduled = true;
        queueMicrotask(() => {
            this.#scheduled = false;
            void this.refresh();
        });
    }

    install(): Promise<void> {
        return this.transport.installGitLab();
    }

    signIn(host: string): Promise<void> {
        return this.transport.startGitLabSignIn(host);
    }

    cancelSignIn(): Promise<void> {
        return this.transport.cancelGitLabSignIn();
    }

    /** Adds a self-managed host; the daemon's answer is the setup after it, which replaces the last one. Rejects with the daemon's reason. */
    async addHost(host: string): Promise<void> {
        this.#apply(await this.transport.addGitLabHost(host));
    }

    /** Removes a self-managed host; as `addHost`. */
    async removeHost(host: string): Promise<void> {
        this.#apply(await this.transport.removeGitLabHost(host));
    }

    /** An answer of a write is the newest: reads under way are dropped. */
    #apply(setup: GitLabSetup): void {
        this.#seq++;
        runInAction(() => {
            this.setup = setup;
            this.status = 'ready';
            this.error = '';
        });
    }
}
