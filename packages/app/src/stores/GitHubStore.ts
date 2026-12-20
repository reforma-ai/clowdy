import { makeAutoObservable, runInAction } from 'mobx';

import { displayError } from '../shared/i18nDaemon';

import type { GitHubSetup, GitHubToolId } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/**
 * What Settings > Source control > GitHub shows, as the daemon says it (`GET /v1/github`): whether `git` and `gh` are on the machine the daemon runs on, who `gh` is signed in as, the install and the
 * sign-in that run. Nothing is read until the page asks (`refresh`); after that the daemon's `github.changed` makes it read again (`changed`), also while the page is closed, so an install that the person
 * left running ends with its toast, as a provider's does. The answer is the daemon's alone: the app keeps no copy of the login.
 */
export class GitHubStore {
    /** The last answer. It stays while a later read fails or runs. */
    setup: GitHubSetup | undefined = undefined;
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
        makeAutoObservable<GitHubStore, 'transport'>(this, { transport: false });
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
            const setup = await this.transport.getGitHubSetup();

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

    install(tool: GitHubToolId): Promise<void> {
        return this.transport.installGitHubTool(tool);
    }

    signIn(): Promise<void> {
        return this.transport.startGitHubSignIn();
    }

    cancelSignIn(): Promise<void> {
        return this.transport.cancelGitHubSignIn();
    }
}
