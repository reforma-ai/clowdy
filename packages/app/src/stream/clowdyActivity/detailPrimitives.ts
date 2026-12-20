import * as m from '@clowdy/i18n/messages';

import { isRecord } from '../toolView';

/** A checkout, worktree or declared place. A missing path is not guessed. */
export function place(value: Record<string, unknown>, label: string): string {
    if (typeof value.path !== 'string' || value.path.length === 0) throw new Error('Result needs the shell display');
    const lines = [`${label}: ${value.path}`];
    if (typeof value.branch === 'string') lines.push(m.desktop_conversation_branch_value0({ value0: value.branch }));
    if (typeof value.base === 'string') lines.push(m.desktop_conversation_base_value0({ value0: value.base }));
    if (typeof value.comparisonBase === 'string')
        lines.push(m.desktop_conversation_comparison_value0({ value0: value.comparisonBase }));
    if (typeof value.chatId === 'string') lines.push(m.desktop_conversation_chat_value0({ value0: value.chatId }));
    if (typeof value.prUrl === 'string')
        lines.push(m.desktop_conversation_pull_request_value0({ value0: value.prUrl }));
    if (value.ready === false) lines.push(m.desktop_conversation_not_ready());
    return lines.join('\n');
}

export function countLine(label: string, value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new Error('Result needs the shell display');
    const counts = Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number');
    if (counts.length !== Object.keys(value).length) throw new Error('Result needs the shell display');
    if (!counts.length) return undefined;
    return `${label}: ${counts.map(([name, count]) => `${name} ${count}`).join(', ')}`;
}

export function keyList(value: unknown, label: string): string | undefined {
    if (!Array.isArray(value)) return undefined;
    if (!value.every(item => typeof item === 'string')) throw new Error('Result needs the shell display');
    return `${label}: ${value.join(', ') || 'none'}`;
}

export function references(items: unknown[]): string {
    return items
        .map(item => {
            if (typeof item === 'string') return item;
            if (isRecord(item) && typeof item.key === 'string') {
                const parts = [item.key, item.title, item.status].filter(
                    (part): part is string => typeof part === 'string' && part.length > 0
                );
                return parts.join(' — ');
            }
            throw new Error('Result needs the shell display');
        })
        .join(', ');
}
