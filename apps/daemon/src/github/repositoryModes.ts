import type { Database } from 'bun:sqlite';
import type { GitHubRepositoryAccessMode } from '@clowdy/protocol';

export interface RepositoryModes {
    read(owner: string, name: string): GitHubRepositoryAccessMode;
    write(owner: string, name: string, mode: GitHubRepositoryAccessMode): void;
}

/** Preferences are keyed by canonical GitHub identity, never by folder or remote name */
export class GitHubRepositoryModes implements RepositoryModes {
    constructor(private readonly db: Database) {}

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
    }
}
