import { content } from './details';

import type { ClowdyActivity } from './types';

export interface FormatContext {
    operation: string;
    args: string[];
    value: Record<string, unknown>;
    externalInput: boolean;
}

/** Include the request alongside a result when the operation carries important inputs. */
export function detailedResult(value: Record<string, unknown>, request = '') {
    return (before: string, after?: string, task?: string): ClowdyActivity => ({
        before,
        after,
        task,
        details: request + content(value),
    });
}

export function requestFlags(args: string[]): string | undefined {
    let request = '';
    const flagLabel: Record<string, string> = {
        prompt: 'Prompt',
        script: 'Script',
        scriptPath: 'Script file',
        args: 'Arguments',
        resume: 'Resume',
        name: 'Name',
        tasks: 'Tasks',
        role: 'Role',
        cwd: 'Folder',
        branch: 'Branch',
        base: 'Base',
    };
    for (const flag of Object.keys(flagLabel)) {
        const values: string[] = [];
        for (let index = 0; index < args.length; index++) {
            const arg = args[index];
            if (arg === `--${flag}`) {
                const next = args[index + 1];
                if (next === undefined || next.startsWith('-')) return undefined;
                values.push(next);
                index += 1;
            } else if (arg?.startsWith(`--${flag}=`)) values.push(arg.slice(flag.length + 3));
        }
        if (values.length) request += `${flagLabel[flag]}: ${values.join(', ')}\n\n`;
    }
    return request;
}

export function formatMessage(group: 'thread' | 'chat', { args, value }: FormatContext): ClowdyActivity | undefined {
    const positional: string[] = [];
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json' || arg.startsWith('--mode=')) continue;
        if (arg === '--mode') {
            if (!args[++index]) return undefined;
            continue;
        }
        if (arg.startsWith('-')) return undefined;
        positional.push(arg);
    }
    if (positional.length !== 2 || !['started', 'queued'].includes(String(value.delivery))) return undefined;
    const [recipient, message] = positional;
    const before = `${value.delivery === 'queued' ? 'Queued' : 'Sent'} ${group} message`;
    if (message && message.length <= 40 && !/[\r\n]/.test(message))
        return { before, after: `${recipient}: ${message}` };
    return detailedResult(value, `Message: ${message}\n\n`)(before, recipient);
}
