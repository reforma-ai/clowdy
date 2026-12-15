import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { Plugin } from 'vite';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const messages = join(root, 'messages');
const projectFiles = [join(root, 'project.inlang/settings.json'), join(root, 'project.inlang/paraglide.config.js')];

export function compileMessages(): Plugin {
    let compiledHash: string | undefined;
    let pending = Promise.resolve();
    let serve = false;

    function compile(watch?: (path: string) => void): Promise<void> {
        pending = pending
            .catch(() => {})
            .then(async () => {
                const entries = await readdir(messages, { recursive: true, withFileTypes: true });
                const catalogs = entries
                    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
                    .map(entry => join(entry.parentPath, entry.name));
                const inputs = [...projectFiles, ...catalogs].sort();
                const directories = entries
                    .filter(entry => entry.isDirectory())
                    .map(entry => join(entry.parentPath, entry.name));
                for (const path of [messages, ...directories, ...inputs]) watch?.(path);

                const hash = createHash('sha256');
                for (const path of inputs) {
                    const contents = await readFile(path);
                    hash.update(path).update('\0').update(contents).update('\0');
                }
                const currentHash = hash.digest('hex');
                if (currentHash === compiledHash) return;

                compiledHash = undefined;
                await run('bun', ['run', 'build'], { cwd: root });
                compiledHash = currentHash;
            });

        return pending;
    }

    return {
        name: 'clowdy:compile-messages',
        onLog(_level, log) {
            // Namespace imports such as m.new_key otherwise compile into undefined.
            if (log.code === 'IMPORT_IS_UNDEFINED') this.error(log);
        },
        configResolved(config) {
            serve = config.command === 'serve';
        },
        buildStart() {
            return compile(path => this.addWatchFile(path));
        },
        watchChange(path) {
            // In build watch mode, buildStart waits for generation before Rolldown reads any modules.
            const file = normalize(path);
            if (serve && (projectFiles.includes(file) || file.startsWith(`${messages}${sep}`))) {
                return compile(path => this.addWatchFile(path));
            }
        },
    };
}
