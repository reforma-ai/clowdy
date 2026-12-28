import { resolve } from 'node:path';

import { formatSize } from '../attachments/message';

/** The commands whose `output` is a file, a folder or a link. */
const OUTPUT_TOOLS: ReadonlySet<string> = new Set(['chat_output_add', 'chat_output_remove']);

/** What an output may be other than a path: a URL, a Markdown link to one, or the ID of an output. */
const NOT_A_PATH = /^(?:[a-z][a-z0-9+.-]+:\/\/|\[.*\]\([a-z][a-z0-9+.-]+:\/\/|cho_\w+$)/is;

/** The arguments of the task commands that name files on the machine: the CLI resolves them from its working folder, as a shell user expects. */
const PATH_ARGUMENTS: Readonly<Record<string, string>> = {
    task_attach: 'paths',
    task_create: 'attach',
    task_update: 'attach',
};

/** Makes the file paths of a task, output or image command absolute, from `cwd`. The slash that ends a folder stays. */
export function resolveTaskFilePaths(toolName: string, input: Record<string, unknown>, cwd: string): void {
    if (OUTPUT_TOOLS.has(toolName) && typeof input.output === 'string') {
        const output = input.output.trim();

        if (output && !NOT_A_PATH.test(output)) {
            input.output = `${resolve(cwd, output)}${/[\\/]$/.test(output) ? '/' : ''}`;
        }

        return;
    }

    if (toolName === 'image_generate') {
        // An attachment is named by its ID too.
        const full = (path: unknown) =>
            typeof path === 'string' && !/^att_\w+$/.test(path.trim())
                ? `${resolve(cwd, path.trim())}${/[\\/]$/.test(path.trim()) ? '/' : ''}`
                : path;

        if (Array.isArray(input.reference)) input.reference = input.reference.map(full);
        if (input.save !== undefined) input.save = full(input.save);

        return;
    }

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
