import { resolve } from 'node:path';

import { formatSize } from '../attachments/message';

/** The arguments of the task commands that name files on the machine: the CLI resolves them from its working folder, as a shell user expects. */
const PATH_ARGUMENTS: Readonly<Record<string, string>> = {
    task_attach: 'paths',
    task_create: 'attach',
    task_update: 'attach',
};

/** Makes the file paths of a task command absolute, from `cwd`; the daemon reads only absolute ones. */
export function resolveTaskFilePaths(toolName: string, input: Record<string, unknown>, cwd: string): void {
    const name = PATH_ARGUMENTS[toolName];
    const value = name === undefined ? undefined : input[name];

    if (name !== undefined && Array.isArray(value)) {
        input[name] = value.map(path => (typeof path === 'string' ? resolve(cwd, path) : path));
    }
}

interface AttachedFile {
    id: string;
    name: string;
    mediaType: string;
    size: number;
}

/** The text a task file command prints without `--json`; `undefined` keeps the result as the daemon wrote it. */
export function taskFilesText(toolName: string, result: unknown): string | undefined {
    if (typeof result !== 'object' || result === null) {
        return undefined;
    }

    if (toolName === 'task_attach' && 'attachments' in result && Array.isArray(result.attachments)) {
        return (result.attachments as AttachedFile[])
            .map(file => `Attached ${file.name} (${file.mediaType}, ${formatSize(file.size)}) as ${file.id}`)
            .join('\n');
    }

    if (toolName === 'task_detach' && 'detached' in result && 'task' in result) {
        const { detached, task } = result as { detached: { name: string }; task: string };

        return `Detached ${detached.name} from ${task}`;
    }

    return undefined;
}
