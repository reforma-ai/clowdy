import * as m from '@clowdy/i18n/messages';

import { isRecord } from '../toolView';
import { countLine, keyList, place, references } from './detailPrimitives';

export function taskProgress(entry: Record<string, unknown>) {
    let checklist: string | undefined;
    if (entry.checklist !== undefined) {
        if (
            !isRecord(entry.checklist) ||
            typeof entry.checklist.done !== 'number' ||
            typeof entry.checklist.total !== 'number'
        )
            throw new Error('Result needs the shell display');
        checklist = m.desktop_conversation_checklist_value0_value1({
            value0: entry.checklist.done,
            value1: entry.checklist.total,
        });
    }
    let children: string | undefined;
    if (Array.isArray(entry.children))
        children = m.desktop_conversation_children_value0({ value0: references(entry.children) });
    else if (entry.children !== undefined) {
        if (!isRecord(entry.children) || Object.values(entry.children).some(count => typeof count !== 'number'))
            throw new Error('Result needs the shell display');
        children = `Children: ${Object.entries(entry.children)
            .map(([state, count]) => `${state} ${count}`)
            .join(', ')}`;
    }
    return [checklist, children, countLine('Below', entry.descendants)];
}

export function taskWork(entry: Record<string, unknown>, line: (entry: unknown) => string) {
    return [
        Array.isArray(entry.locations) &&
            entry.locations.length > 0 &&
            entry.locations.map(item => place(isRecord(item) ? item : {}, 'Place')).join('\n'),
        Array.isArray(entry.activeRuns) &&
            entry.activeRuns.length > 0 &&
            `Working: ${entry.activeRuns
                .map(item => {
                    if (!isRecord(item)) throw new Error('Result needs the shell display');
                    const parts = [item.runId, item.name, item.role, item.status].filter(
                        (part): part is string => typeof part === 'string' && part.length > 0
                    );
                    if (!parts.length) throw new Error('Result needs the shell display');
                    return parts.join(' — ');
                })
                .join(', ')}`,
        Array.isArray(entry.latestComments) &&
            (() => {
                const comments = entry.latestComments.map(line).filter(Boolean);
                if (comments.length !== entry.latestComments.length) throw new Error('Result needs the shell display');
                return comments.length > 0 && `Latest comments:\n${comments.join('\n\n')}`;
            })(),
    ];
}

export function taskRelations(entry: Record<string, unknown>) {
    return [
        Array.isArray(entry.dependsOn) &&
            entry.dependsOn.length > 0 &&
            m.desktop_conversation_depends_on_value0({ value0: references(entry.dependsOn) }),
        Array.isArray(entry.blocks) &&
            entry.blocks.length > 0 &&
            m.desktop_conversation_blocks_value0({ value0: references(entry.blocks) }),
        Array.isArray(entry.blockedBy) &&
            entry.blockedBy.length > 0 &&
            m.desktop_conversation_blocked_by_value0({ value0: references(entry.blockedBy) }),
        Array.isArray(entry.labels) &&
            entry.labels.length > 0 &&
            m.desktop_conversation_labels_value0({ value0: references(entry.labels) }),
    ];
}

export function taskResultDetails(value: Record<string, unknown>, sections: string[]): void {
    for (const [field, label] of [
        ['archived', 'Archived'],
        ['canceled', 'Canceled'],
        ['restored', 'Restored'],
    ] as const) {
        if (Array.isArray(value[field])) {
            const text = keyList(value[field], label);
            if (text) sections.push(text);
        }
    }
    if (Array.isArray(value.statuses)) {
        const names = value.statuses.map(item => {
            if (typeof item === 'string') return item;
            if (isRecord(item) && typeof item.name === 'string') return item.name;
            throw new Error('Result needs the shell display');
        });
        if (names.length) sections.push(m.desktop_conversation_statuses_value0({ value0: names.join(', ') }));
    }
    if (Array.isArray(value.labels)) {
        if (!value.labels.every(item => typeof item === 'string')) throw new Error('Result needs the shell display');
        if (value.labels.length)
            sections.push(m.desktop_conversation_space_labels_value0({ value0: value.labels.join(', ') }));
    }
}
