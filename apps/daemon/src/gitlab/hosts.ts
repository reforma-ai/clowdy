import { GITHUB_HOSTS, GITLAB_COM, gitLabHostOf } from '@clowdy/protocol';

import { invalid } from '../errors';

import type { Database } from 'bun:sqlite';
import type { GitHubRepo } from '@clowdy/protocol';
import type { Glab } from './glab';

/** The `app_settings` key of the self-managed GitLab hosts the user added: a JSON list of hostnames. */
const KEY = 'gitlabHosts';

/** At most this many self-managed hosts are kept. */
const MAX_HOSTS = 50;

/** The hostname of a repository's host: `repo.host` keeps a web port (`gitlab.example.com:8443`), a GitLab host is a hostname. */
export function hostnameOf(repo: Pick<GitHubRepo, 'host'>): string {
    return repo.host.replace(/:\d+$/, '');
}

/**
 * GitLab.com, explicitly registered hosts, and glab-authenticated configured hosts. Discovery stays in memory; arbitrary remotes never supply discovery candidates.
 */
export class GitLabHosts {
    #discovered: Array<{ host: string; login: string }> = [];
    #refresh?: Promise<void>;

    constructor(
        private readonly db: Database,
        private readonly glab?: Glab,
        private readonly changed = () => {}
    ) {}

    /** Refresh before classification, sharing concurrent reads but never retaining a stale discovery result. */
    refresh(): Promise<void> {
        const glab = this.glab;
        if (!glab) return Promise.resolve();
        if (this.#refresh) return this.#refresh;
        this.#refresh = (async () => {
            const hosts = await glab.authenticatedHosts().catch(() => []);
            if (JSON.stringify(hosts) !== JSON.stringify(this.#discovered)) {
                this.#discovered = hosts;
                glab.forget();
                this.changed();
            }
        })().finally(() => {
            this.#refresh = undefined;
        });
        return this.#refresh;
    }

    /** The self-managed hosts, in the order they were added. */
    custom(): string[] {
        const value = this.db
            .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
            .get(KEY)?.value;

        if (value === undefined) return [];

        try {
            const parsed: unknown = JSON.parse(value);

            return Array.isArray(parsed)
                ? parsed.filter((host): host is string => typeof host === 'string' && gitLabHostOf(host) === host)
                : [];
        } catch {
            return [];
        }
    }

    /** Every GitLab host: GitLab.com first. */
    all(): string[] {
        return [...new Set([GITLAB_COM, ...this.custom(), ...this.#discovered.map(entry => entry.host)])];
    }

    /** Whether the hostname (a port is ignored) is a GitLab host. */
    has(host: string): boolean {
        const name = host.toLowerCase().replace(/:\d+$/, '');

        return this.all().includes(name);
    }

    /** Whether the repository is on a GitLab host. */
    holds(repo: Pick<GitHubRepo, 'host'>): boolean {
        return this.has(hostnameOf(repo));
    }

    /** Whether the repository's host is GitLab.com or explicitly added in Settings, without needing `glab` discovery. */
    isRegistered(repo: Pick<GitHubRepo, 'host'>): boolean {
        const name = hostnameOf(repo).toLowerCase();

        return name === GITLAB_COM || this.custom().includes(name);
    }

    /** Adds a self-managed host by what the user typed; gives the hostname kept. */
    add(text: string): string {
        const host = gitLabHostOf(text);

        if (!host) throw invalid('Enter the hostname of a GitLab instance');
        if (host === GITLAB_COM) throw invalid('GitLab.com is already added');
        if (GITHUB_HOSTS.includes(host)) throw invalid('This hostname is GitHub');

        const hosts = this.custom();

        if (hosts.includes(host)) return host;
        if (hosts.length >= MAX_HOSTS) throw invalid(`Clowdy keeps at most ${MAX_HOSTS} GitLab hosts`);

        this.#write([...hosts, host]);

        return host;
    }

    /** Removes a self-managed host; removing one that is not there does nothing. */
    remove(text: string): void {
        const host = gitLabHostOf(text);

        if (host === GITLAB_COM) throw invalid('GitLab.com cannot be removed');
        if (!host) throw invalid('Enter the hostname of a GitLab instance');

        this.#write(this.custom().filter(entry => entry !== host));
    }

    #write(hosts: string[]): void {
        this.db
            .query(
                'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
            )
            .run(KEY, JSON.stringify(hosts));
    }
}
