import { formatChat } from './clowdyActivity/chat';
import { formatOther } from './clowdyActivity/other';
import { parseOutput } from './clowdyActivity/output';
import { commandArgv } from './clowdyActivity/shell';
import { formatTask } from './clowdyActivity/task';
import { formatThread } from './clowdyActivity/thread';
import { formatWorkflow } from './clowdyActivity/workflow';
import { isRecord } from './toolView';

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
    if (
        !['bash', 'shell', 'run', 'runcommand', 'exec', 'execcommand', 'terminal', 'command'].includes(
            name.toLowerCase().replace(/[^a-z0-9]/g, '')
        )
    )
        return undefined;
    const command =
        typeof input === 'string'
            ? input
            : isRecord(input)
              ? (input.command ?? input.cmd ?? input.CommandLine)
              : undefined;
    const argv = Array.isArray(command)
        ? command.every(part => typeof part === 'string')
            ? commandArgv(command)
            : undefined
        : typeof command === 'string'
          ? commandArgv(command)
          : undefined;
    if (!argv || !argv[1] || !argv[2] || argv[1].startsWith('-') || argv[2].startsWith('-')) return undefined;
    const [, group, operation, ...args] = argv;
    return { group, operation, args, externalInput: args.some(arg => /^--[^=]+-file(?:=|$)/.test(arg)) };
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
    const context = { operation, args, value, externalInput: command.externalInput };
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
            default:
                return formatOther(group, context);
        }
    } catch {
        return undefined;
    }
}
