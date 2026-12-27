import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The folder an agent's program is started in when no project is meant (who is signed in, its models, its own updater, npm). It is empty and the account's own: these
 * programs read settings, plugins and an `.npmrc` from the folder they start in, and any user of a server can put such files in the system's temporary folder. That
 * folder is used only where there is no data folder.
 */
export function neutralDir(dataDir: string | undefined): string {
    if (!dataDir) return tmpdir();

    const dir = join(dataDir, 'neutral');
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    return dir;
}
