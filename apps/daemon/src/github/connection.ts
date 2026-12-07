import { CommandError, conflict } from '../errors';
import { inheritedEnv } from '../process/env';
import { GITHUB_INSTALL_URL, GitHubAppError } from './appAuth';

import type {
    GitHubAppAuthorization,
    GitHubAppDisconnectResult,
    GitHubAppStatus,
    GitHubRepositoryAccess,
    GitHubRepositoryAccessModeRequest,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { GitHubAppAuth } from './appAuth';
import type { GitHubGitTransport } from './gitTransport';
import type { RepositoryModes } from './repositoryModes';

export interface GitHubConnectionOptions {
    auth: Pick<GitHubAppAuth, 'authorize' | 'cancelAuthorization' | 'disconnect' | 'connected' | 'checkRepository'>;
    modes?: RepositoryModes;
    modeChanged?: () => void;
    network: Pick<GitHubGitTransport, 'route'>;
    /** Tells the clients that `GET /v1/github/app` changed (`github.changed`). */
    announce: () => void;
    /** The environment the origin's addresses are read in: the daemon's own. */
    env?: () => Record<string, string>;
}

/**
 * The Clowdy GitHub App connection as the app shows it: the device authorization (one at a time, its code in `read`, every change announced), the disconnect, and
 * whether a place's origin is a GitHub.com repository granted to the app. It never returns a token: it only learns whether one is stored.
 */
export class GitHubConnection {
    readonly #options: GitHubConnectionOptions;
    #authorization?: GitHubAppAuthorization;
    #authorizing = false;
    #failure?: GitHubAppStatus['failure'];
    #flow = 0;

    constructor(options: GitHubConnectionOptions) {
        this.#options = options;
    }

    async read(): Promise<GitHubAppStatus> {
        return {
            connected: await this.#options.auth.connected(),
            ...(this.#authorizing && { authorizing: true }),
            ...(this.#authorization && { authorization: this.#authorization }),
            ...(this.#failure && { failure: this.#failure }),
            installUrl: GITHUB_INSTALL_URL,
        };
    }

    /** Starts a device authorization, replacing one in progress, and answers at once: its code reaches `read` when GitHub gives it. */
    authorize(): void {
        const flow = ++this.#flow;

        this.#authorization = undefined;
        this.#authorizing = true;
        this.#failure = undefined;
        this.#options.announce();

        this.#options.auth
            .authorize(code => {
                if (flow !== this.#flow) return;
                this.#authorizing = false;
                this.#authorization = code;
                this.#options.announce();
            })
            .then(
                () => undefined,
                error => {
                    if (flow !== this.#flow) return;
                    const code = error instanceof GitHubAppError ? error.code : 'unavailable';
                    if (code === 'expired' || code === 'denied' || code === 'unavailable') this.#failure = code;
                }
            )
            .finally(() => {
                if (flow !== this.#flow) return;
                this.#authorizing = false;
                this.#authorization = undefined;
                this.#options.announce();
            });
    }

    cancel(): void {
        this.#flow++;
        this.#authorizing = false;
        this.#options.auth.cancelAuthorization();
        this.#authorization = undefined;
        this.#failure = undefined;
        this.#options.announce();
    }

    async disconnect(): Promise<GitHubAppDisconnectResult> {
        this.#flow++;
        this.#authorizing = false;
        this.#authorization = undefined;
        this.#failure = undefined;
        try {
            return await this.#options.auth.disconnect();
        } finally {
            this.#options.announce();
        }
    }

    async setMode(place: Place, request: GitHubRepositoryAccessModeRequest): Promise<GitHubRepositoryAccess> {
        const route = await this.#options.network.route(
            { cwd: place.path, remote: 'origin' },
            (this.#options.env ?? (() => inheritedEnv()))(),
            false
        );
        if (
            !route ||
            route.owner.toLowerCase() !== request.repository.owner.toLowerCase() ||
            route.name.toLowerCase() !== request.repository.name.toLowerCase()
        )
            throw conflict('The repository changed; refresh and try again');
        if (!this.#options.modes) throw conflict('Repository preferences are unavailable');
        this.#options.modes.write(route.owner, route.name, request.mode);
        this.#options.modeChanged?.();
        this.#options.announce();
        return this.access(place);
    }

    /** Whether built-in GitHub operations can use the place's origin. Reads the origin's addresses, then asks GitHub for the grants; no fetch, no push. */
    async access(place: Place): Promise<GitHubRepositoryAccess> {
        let route: Awaited<ReturnType<GitHubConnectionOptions['network']['route']>>;

        try {
            route = await this.#options.network.route(
                { cwd: place.path, remote: 'origin' },
                (this.#options.env ?? (() => inheritedEnv()))()
            );
        } catch (error) {
            if (error instanceof CommandError && error.code === 'conflict')
                return { state: 'invalid_remote', detail: error.message };
            throw error;
        }

        if (!route) return { state: 'not_github' };

        const access = await this.#options.auth.checkRepository(route.owner, route.name);

        return {
            state: access.state,
            mode: this.#options.modes?.read(route.owner, route.name) ?? 'native',
            owner: route.owner,
            name: route.name,
            installUrl: access.state === 'granted' ? GITHUB_INSTALL_URL : access.installUrl,
        };
    }
}
