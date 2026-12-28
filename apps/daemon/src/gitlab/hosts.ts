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

/** The project id GitLab's REST API takes: the full path, nested groups included, encoded as one segment. */
export function projectId(repo: GitHubRepo): string {
    return encodeURIComponent(`${repo.owner}/${repo.name}`);
}

/**
 * GitLab.com, explicitly registered hosts, and hosts glab confirms are configured and signed in. Discovery stays in memory.
 */
export class GitLabHosts {
    #discovered = new Map<string, string>();
    readonly #refreshes = new Map<string | undefined, Promise<void>>();
    #targetedDuringScan?: Set<string>;

    constructor(
        private readonly db: Database,
        private readonly glab?: Glab,
        private readonly changed = () => {}
    ) {}

    /** Refresh the host of a place independently of the full list Settings discovers. */
    refresh(host?: string): Promise<void> {
        const glab = this.glab;
        if (!glab) return Promise.resolve();
        const pending = this.#refreshes.get(host);
        if (pending) return pending;
        if (host === undefined) {
            this.#targetedDuringScan = new Set([...this.#refreshes.keys()].filter(name => name !== undefined));
        } else {
            this.#targetedDuringScan?.add(host);
        }
        const request = (async () => {
            const hosts = await glab.authenticatedHosts(host).catch(() => undefined);
            if (!host && !hosts) return;

            const discovered = host ? new Map(this.#discovered) : new Map<string, string>();
            if (host && !hosts?.length) discovered.delete(host);
            for (const entry of hosts ?? []) discovered.set(entry.host, entry.login);
            if (!host && this.#targetedDuringScan) {
                // A full scan may finish after a newer targeted result for the same host.
                for (const name of this.#targetedDuringScan) {
                    const login = this.#discovered.get(name);
                    if (login === undefined) discovered.delete(name);
                    else discovered.set(name, login);
                }
            }

            if (
                [...discovered].some(([name, login]) => this.#discovered.get(name) !== login) ||
                discovered.size !== this.#discovered.size
            ) {
                this.#discovered = discovered;
                glab.forget(host);
                this.changed();
            }
        })().finally(() => {
            this.#refreshes.delete(host);
            if (host === undefined) this.#targetedDuringScan = undefined;
        });
        this.#refreshes.set(host, request);
        return request;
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
        return [...new Set([GITLAB_COM, ...this.custom(), ...this.#discovered.keys()])];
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
