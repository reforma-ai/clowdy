import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

export function formatOther(group: string, { operation, args, value }: FormatContext): ClowdyActivity | undefined {
    if (
        group === 'board' &&
        operation === 'post' &&
        value.broadcast &&
        typeof value.broadcast === 'object' &&
        !Array.isArray(value.broadcast) &&
        Array.isArray((value.broadcast as Record<string, unknown>).delivered)
    ) {
        const broadcast = value.broadcast as { delivered: unknown[] };
        const peers = broadcast.delivered.filter(
            (entry): entry is { title?: unknown; chatId?: unknown } =>
                Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
        );
        if (peers.length !== broadcast.delivered.length) return undefined;
        const count = peers.length;
        const target = count === 0 ? 'no active chats' : count === 1 ? '1 chat' : `${count} chats`;
        const names = peers
            .map(entry =>
                typeof entry.title === 'string' && entry.title.trim()
                    ? entry.title.trim()
                    : typeof entry.chatId === 'string'
                      ? entry.chatId
                      : undefined
            )
            .filter((name): name is string => Boolean(name));
        const details = [
            typeof value.text === 'string' && value.text.trim() ? value.text.trim() : undefined,
            names.length > 0 ? names.join('\n') : undefined,
        ]
            .filter(Boolean)
            .join('\n\n');
        return { before: 'Broadcast to worktree', after: target, ...(details && { details }) };
    }
    if (
        group === 'git' &&
        operation === 'pr-attribution' &&
        typeof value.enabled === 'boolean' &&
        args.every(arg => arg === '--json')
    )
        return { before: `PR attribution ${value.enabled ? 'enabled' : 'disabled'}` };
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
