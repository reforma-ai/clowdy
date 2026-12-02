import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

export function formatOther(group: string, { operation, args, value }: FormatContext): ClowdyActivity | undefined {
    if (
        group === 'git' &&
        operation === 'pr-attribution' &&
        typeof value.enabled === 'boolean' &&
        args.every(arg => arg === '--json')
    )
        return { before: `Pull request attribution ${value.enabled ? 'enabled' : 'disabled'}` };
    if (
        group === 'worktree' &&
        operation === 'name' &&
        args.filter(arg => arg !== '--json').length === 1 &&
        !args.filter(arg => arg !== '--json')[0].startsWith('-') &&
        typeof value.branch === 'string' &&
        typeof value.previous === 'string' &&
        value.branch.length > 0 &&
        value.previous.length > 0 &&
        value.branch.length + value.previous.length <= 100 &&
        !/[\r\n]/.test(value.branch + value.previous)
    )
        return { before: 'Renamed worktree branch', after: `${value.previous} → ${value.branch}` };
    return undefined;
}
