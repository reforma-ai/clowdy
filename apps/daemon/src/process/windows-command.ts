import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { windowsPowerShell } from './powershell';

/** The official Cursor launcher delegates to the bundled Node and entry point. */
function cursorPayload(launcher: string) {
    const dir = dirname(launcher);
    const payload = (folder: string) => {
        const command = join(folder, 'node.exe');
        const entry = join(folder, 'index.js');
        return existsSync(command) && existsSync(entry) ? { command, entry } : undefined;
    };
    const adjacent = payload(dir);
    if (adjacent) return adjacent;
    const versions = join(dir, 'versions');
    try {
        // Match published releases only. The vendor's launcher manages staged updates.
        const latest = readdirSync(versions, { withFileTypes: true })
            .filter(
                entry =>
                    entry.isDirectory() &&
                    /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i.test(entry.name)
            )
            .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))[0];
        return latest && payload(join(versions, latest.name));
    } catch {
        return undefined;
    }
}

/** Keep arguments as an array and start Cursor's native executable with its ACP pipes intact. */
export function windowsScriptCommand(command: string, args: string[], platform = process.platform, env = process.env) {
    if (platform !== 'win32' || !/\.ps1$/i.test(command)) return { command, args, env };
    const local = env.LOCALAPPDATA;
    if (local && resolve(command).toLowerCase() === join(local, 'cursor-agent', 'cursor-agent.ps1').toLowerCase()) {
        const cursor = cursorPayload(command);
        if (cursor) {
            return {
                command: cursor.command,
                args: [cursor.entry, ...args],
                env: {
                    ...env,
                    CURSOR_INVOKED_AS: env.CURSOR_INVOKED_AS || 'cursor-agent.ps1',
                    NODE_COMPILE_CACHE: env.NODE_COMPILE_CACHE || join(local, 'cursor-compile-cache'),
                },
            };
        }
    }
    const shell = windowsPowerShell(env.SystemRoot);
    return shell ? { command: shell, args: ['-NoProfile', '-File', command, ...args], env } : { command, args, env };
}
