import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The folder of the data directory that holds the files (`system-prompts/`). */
const FOLDER = 'system-prompts';

/** A file nobody asked for in this long goes: every launch writes (or touches) the file it needs again, so only a process that has run longer than this could miss one. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Writes the system prompt to a file of its own under the daemon's data directory, for an agent that is told where to read its standing instructions from
 * (`AgentSpec.systemPromptEnv`), and gives its path. The name is the hash of the text, so one prompt is one file however many sessions use it (a session
 * that ends does not take it from another that runs), the mode is 0600 and the folder 0700, and a file that already holds the text is only touched. A file is
 * made whole before it has its name (a rename), so an agent that reads it as another session starts never sees half of it. Files not touched for a week are removed.
 */
export async function systemPromptFile(dataDir: string, text: string, now = Date.now()): Promise<string> {
    const folder = join(dataDir, FOLDER);
    const file = join(folder, `${createHash('sha256').update(text).digest('hex').slice(0, 32)}.md`);

    await mkdir(folder, { recursive: true, mode: 0o700 });

    if ((await readFile(file, 'utf8').catch(() => undefined)) === text) {
        await utimes(file, now / 1000, now / 1000);
    } else {
        const draft = `${file}.${randomUUID()}.tmp`;

        await writeFile(draft, text, { mode: 0o600 });
        await rename(draft, file);
    }

    await prune(folder, now).catch(() => undefined);

    return file;
}

/** Removes the files of the folder that nothing has asked for in a week, and any draft that was left behind. */
async function prune(folder: string, now: number): Promise<void> {
    for (const name of await readdir(folder)) {
        const path = join(folder, name);
        const modified = (await stat(path).catch(() => undefined))?.mtimeMs;

        if (modified !== undefined && now - modified > KEEP_MS) await rm(path, { force: true });
    }
}
