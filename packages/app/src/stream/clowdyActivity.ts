import { formatChat } from './clowdyActivity/chat';
import { formatMemory } from './clowdyActivity/memory';
import { formatOther } from './clowdyActivity/other';
import { parseOutput } from './clowdyActivity/output';
import { commandArgv } from './clowdyActivity/shell';
import { formatTask } from './clowdyActivity/task';
import { formatThread } from './clowdyActivity/thread';
import { formatWorkflow } from './clowdyActivity/workflow';
import { extractShellCommand } from './shellCommand';

import type { ClowdyActivity } from './clowdyActivity/types';

export type { ClowdyActivity } from './clowdyActivity/types';

export interface ClowdyCommand {
    group: string;
    operation: string;
    args: string[];
    externalInput: boolean;
}

/** Recognize the invocation independently of its result and execution state. */
export function clowdyCommand(name: string, input: unknown): ClowdyCommand | undefined {
    const command = extractShellCommand(name, input);
    const argv = command === undefined ? undefined : commandArgv(command);
    if (!argv || !argv[1] || !argv[2] || argv[1].startsWith('-') || argv[2].startsWith('-')) return undefined;
    const [, group, operation, ...args] = argv;
    return { group, operation, args, externalInput: args.some(arg => /^--[^=]+-file(?:=|$)/.test(arg)) };
}

/** True when a shell tool call runs `clowdy image generate` (excluding `--help`), whose own `image_generation` card renders in the stream. */
export function isImageGenerateCommand(name: string, input: unknown): boolean {
    const command = clowdyCommand(name, input);
    return (
        command?.group === 'image' &&
        command.operation === 'generate' &&
        !command.args.includes('--help') &&
        !command.args.includes('-h')
    );
}

/** True when a shell tool call runs `clowdy chat share-image` (excluding `--help`), whose own `chat_share_image` preview renders in the stream. */
export function isShareImageCommand(name: string, input: unknown): boolean {
    const command = clowdyCommand(name, input);
    return (
        command?.group === 'chat' &&
        command.operation === 'share-image' &&
        !command.args.includes('--help') &&
        !command.args.includes('-h')
    );
}

/** The body of the one quoted heredoc a command string ends with (`<<'EOF'` … `EOF`), as the command read it. */
function heredocOf(command: string | readonly string[] | undefined): string | undefined {
    if (typeof command !== 'string' || !command.includes('\n')) return undefined;
    const [first = '', ...lines] = command.split('\n');
    const marker = /<<\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*$/.exec(first);
    const end = marker ? lines.indexOf(marker[2]!) : -1;
    return end < 0 ? undefined : lines.slice(0, end).join('\n');
}

/** Compact only when the complete result proves the expected operation returned. */
export function clowdyActivity(
    name: string,
    input: unknown,
    output: unknown,
    state: string,
    error?: string
): ClowdyActivity | undefined {
    if (state !== 'done' || error) return undefined;
    const command = clowdyCommand(name, input);
    if (!command || command.args.includes('--help') || command.args.includes('-h')) return undefined;
    if (command.group === 'board' && command.operation === 'post' && (output === undefined || output === ''))
        return { before: 'Posted to board' };
    const value = parseOutput(output, command.group === 'workflow' && command.operation === 'list');
    if (!value) return undefined;
    const { group, operation, args } = command;
    const stdin = command.externalInput ? heredocOf(extractShellCommand(name, input)) : undefined;
    const context = {
        operation,
        args,
        value,
        externalInput: command.externalInput,
        ...(stdin !== undefined && { stdin }),
    };
    try {
        switch (group) {
            case 'task':
                return formatTask(context);
            case 'thread':
                return formatThread(context);
            case 'chat':
                return formatChat(context);
            case 'workflow':
                return formatWorkflow(context);
            case 'memory':
                return formatMemory(context);
            default:
                return formatOther(group, context);
        }
    } catch {
        return undefined;
    }
}
