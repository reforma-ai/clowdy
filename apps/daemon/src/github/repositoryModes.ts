import type { Database } from 'bun:sqlite';
import type { GitHubRepositoryAccessMode } from '@clowdy/protocol';

export interface RepositoryModes {
    read(owner: string, name: string): GitHubRepositoryAccessMode;
    write(owner: string, name: string, mode: GitHubRepositoryAccessMode): void;
}

/** Preferences are keyed by canonical GitHub identity, never by folder or remote name */
export class GitHubRepositoryModes implements RepositoryModes {
    /** `changed` hears of every write, with the repositories the App is used for since. */
    constructor(
        private readonly db: Database,
        private readonly changed?: (repositories: string[]) => void
    ) {}

    /** The repositories in App mode, as `owner/name` in lower case. */
    appRepositories(): string[] {
        return this.db
            .query<{ key: string }, []>(
                "SELECT key FROM app_settings WHERE key LIKE 'githubGitMode:github.com/%' AND value = 'app' ORDER BY key"
            )
            .all()
            .map(({ key }) => key.slice('githubGitMode:github.com/'.length));
    }

    #key(owner: string, name: string): string {
        return `githubGitMode:github.com/${owner.toLowerCase()}/${name.toLowerCase()}`;
    }

    read(owner: string, name: string): GitHubRepositoryAccessMode {
        const value = this.db
            .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
            .get(this.#key(owner, name))?.value;
        return value === 'app' ? 'app' : 'native';
    }

    write(owner: string, name: string, mode: GitHubRepositoryAccessMode): void {
        this.db
            .query(
                'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
            )
            .run(this.#key(owner, name), mode);
        this.changed?.(this.appRepositories());
    }
}
