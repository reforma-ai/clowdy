/** Versioned, presentation-only state shared by native activity surfaces. No daemon credentials cross this boundary. */
export interface NativeActivityTarget {
    projectId: string;
    chatId: string;
    runId?: string;
    newDraftId?: string;
}
export interface NativeActivityEntry {
    id: string;
    title: string;
    target: NativeActivityTarget;
    depth: number;
    working: boolean;
    unread: boolean;
    attention: boolean;
    draft: boolean;
    context: boolean;
}
export interface NativeActivityAnchor {
    x: number;
    y: number;
    width: number;
    height: number;
    source: 'tray' | 'notch';
}

export interface NativeActivityPopoverSize {
    width: number;
    height: number;
}

export function parseNativeActivityPopoverSize(value: unknown): NativeActivityPopoverSize | null | undefined {
    if (value === null) return null;
    if (!record(value)) return undefined;
    const { width, height } = value;
    if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height))
        return undefined;
    const roundedWidth = Math.round(width);
    const roundedHeight = Math.round(height);
    if (roundedWidth < 120 || roundedWidth > 800 || roundedHeight < 48 || roundedHeight > 800) return undefined;
    return { width: roundedWidth, height: roundedHeight };
}

export type NativeActivityPlacement = 'menu-bar' | 'notch' | 'dynamic-island';

export interface NativeActivityCapabilities {
    tray: boolean;
    notch: boolean;
    dynamicIsland: boolean;
}

export interface NativeActivityNotification {
    kind?: 'completion' | 'attention' | 'failure';
    title: string;
    body: string;
    projectName?: string;
    projectId: string;
    chatId: string;
}

export interface NativeActivitySnapshot {
    version: 1;
    enabled: boolean;
    placement?: NativeActivityPlacement;
    hideWhenIdle?: boolean;
    status: 'loading' | 'ready' | 'unavailable';
    counts: { working: number; unread: number; attention: number; drafts: number };
    groups: { projectId: string; name: string; entries: NativeActivityEntry[] }[];
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const text = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096;
export function parseNativeActivityNotification(value: unknown): NativeActivityNotification | undefined {
    if (!record(value) || !text(value.title) || !text(value.body) || !text(value.projectId) || !value.projectId) return;
    if (!text(value.chatId) || !value.chatId) return;
    if (
        value.kind !== undefined &&
        value.kind !== 'completion' &&
        value.kind !== 'attention' &&
        value.kind !== 'failure'
    )
        return;
    if (value.projectName !== undefined && !text(value.projectName)) return;
    return {
        ...(value.kind !== undefined && { kind: value.kind }),
        title: value.title,
        body: value.body,
        ...(value.projectName !== undefined && { projectName: value.projectName }),
        projectId: value.projectId,
        chatId: value.chatId,
    };
}

export function parseNativeActivityTarget(value: unknown): NativeActivityTarget | undefined {
    if (!record(value) || !text(value.projectId) || !value.projectId || !text(value.chatId)) return;
    if (value.runId !== undefined && !text(value.runId)) return;
    if (value.newDraftId !== undefined && !text(value.newDraftId)) return;
    if (!value.chatId && !value.newDraftId) return;
    return {
        projectId: value.projectId,
        chatId: value.chatId,
        ...(value.runId !== undefined && { runId: value.runId }),
        ...(value.newDraftId !== undefined && { newDraftId: value.newDraftId }),
    };
}
export function parseNativeActivitySnapshot(value: unknown): NativeActivitySnapshot | undefined {
    if (!record(value) || value.version !== 1 || typeof value.enabled !== 'boolean') return;
    if (
        value.placement !== undefined &&
        value.placement !== 'menu-bar' &&
        value.placement !== 'notch' &&
        value.placement !== 'dynamic-island'
    )
        return;
    if (value.hideWhenIdle !== undefined && typeof value.hideWhenIdle !== 'boolean') return;
    if (value.status !== 'loading' && value.status !== 'ready' && value.status !== 'unavailable') return;
    if (!record(value.counts) || !Array.isArray(value.groups) || value.groups.length > 1000) return;
    const counts = value.counts;
    for (const key of ['working', 'unread', 'attention', 'drafts']) {
        if (!Number.isSafeInteger(counts[key]) || (counts[key] as number) < 0) return;
    }
    const groups: NativeActivitySnapshot['groups'] = [];
    let size = 0;
    for (const group of value.groups) {
        if (!record(group) || !text(group.projectId) || !text(group.name) || !Array.isArray(group.entries)) return;
        size += group.entries.length;
        if (size > 10000) return;
        const entries: NativeActivityEntry[] = [];
        for (const entry of group.entries) {
            if (!record(entry) || !text(entry.id) || !text(entry.title)) return;
            const target = parseNativeActivityTarget(entry.target);
            if (!target || target.projectId !== group.projectId) return;
            if (!Number.isSafeInteger(entry.depth) || (entry.depth as number) < 0 || (entry.depth as number) > 1000)
                return;
            if (['working', 'unread', 'attention', 'draft', 'context'].some(key => typeof entry[key] !== 'boolean'))
                return;
            entries.push({
                id: entry.id,
                title: entry.title,
                target,
                depth: entry.depth as number,
                working: entry.working as boolean,
                unread: entry.unread as boolean,
                attention: entry.attention as boolean,
                draft: entry.draft as boolean,
                context: entry.context as boolean,
            });
        }
        groups.push({ projectId: group.projectId, name: group.name, entries });
    }
    return {
        version: 1,
        enabled: value.enabled,
        ...(value.placement !== undefined && { placement: value.placement }),
        ...(value.hideWhenIdle !== undefined && { hideWhenIdle: value.hideWhenIdle }),
        status: value.status,
        counts: {
            working: counts.working as number,
            unread: counts.unread as number,
            attention: counts.attention as number,
            drafts: counts.drafts as number,
        },
        groups,
    };
}
