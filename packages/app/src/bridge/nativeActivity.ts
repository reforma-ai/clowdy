import type { AutoAnswerCountdown } from '@clowdy/protocol';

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
    kind?: 'chat' | 'subagent';
    engine?: string;
    target: NativeActivityTarget;
    depth: number;
    working: boolean;
    unread: boolean;
    attention: boolean;
    autoAnswer?: AutoAnswerCountdown;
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
    /** Live Activities can be shown, in Apple's island or squeezed into the menu bar. */
    dynamicIsland: boolean;
    /** A display is on that has Apple's own Dynamic Island around its camera. Older shells do not say. */
    islandDisplay?: boolean;
}

export const MAX_PROJECT_ICON_DATA_URL_LENGTH = 64 * 1024;

export interface NativeActivityNotification {
    kind?: 'completion' | 'attention' | 'failure';
    title: string;
    body: string;
    projectName?: string;
    projectIcon?: NativeActivityGroupIcon;
    projectIconDataUrl?: string;
    projectId: string;
    chatId: string;
    runId?: string;
    autoAnswer?: AutoAnswerCountdown;
}

export interface NativeActivityGroupIcon {
    hue?: number;
    personal?: boolean;
}

export const NATIVE_ISLAND_TONES = ['success', 'warning', 'danger', 'accent', 'neutral'] as const;

/** A row of the system's Dynamic Island, already in the look of the dropdown's row. */
export interface NativeIslandEntry {
    id: string;
    title: string;
    kind: 'chat' | 'subagent';
    engine?: string;
    depth: number;
    /** The Space's name, on a row that is not under its Space. */
    space?: string;
    tone: (typeof NATIVE_ISLAND_TONES)[number];
    ring: boolean;
    live: boolean;
    autoAnswer?: AutoAnswerCountdown;
    progress?: { completed: number; total: number };
    projectId: string;
    chatId: string;
}

export interface NativeIslandGroup {
    title: string;
    /** The group of what waits for the user, above the Spaces. */
    waiting: boolean;
    icon?: NativeActivityGroupIcon;
    iconDataUrl?: string;
    entries: NativeIslandEntry[];
}

export interface NativeActivitySnapshot {
    version: 1;
    enabled: boolean;
    placement?: NativeActivityPlacement;
    hideWhenIdle?: boolean;
    status: 'loading' | 'ready' | 'unavailable';
    counts: { working: number; unread: number; attention: number; drafts: number };
    groups: { projectId: string; name: string; icon?: NativeActivityGroupIcon; entries: NativeActivityEntry[] }[];
    /** The place follows the display, so a disabled snapshot can be only until the lid opens again. */
    automatic?: boolean;
    /** What fits in the Dynamic Island, sent only while it is the placement. */
    island?: NativeIslandGroup[];
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const text = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096;

function parseGroupIcon(value: unknown): NativeActivityGroupIcon | undefined {
    if (!record(value)) return;
    const parsed: NativeActivityGroupIcon = {};
    if (value.hue !== undefined) {
        if (!Number.isSafeInteger(value.hue) || (value.hue as number) < 0 || (value.hue as number) >= 360) return;
        parsed.hue = value.hue as number;
    }
    if (value.personal !== undefined) {
        if (typeof value.personal !== 'boolean') return;
        parsed.personal = value.personal;
    }
    return parsed;
}

const isIconDataUrl = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.startsWith('data:image/png;base64,') &&
    value.length <= MAX_PROJECT_ICON_DATA_URL_LENGTH;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function parseCountdown(value: unknown): AutoAnswerCountdown | undefined {
    if (!record(value) || !count(value.from) || !count(value.at) || value.at <= value.from) return;
    return { from: value.from, at: value.at };
}

function parseIslandEntry(value: unknown): NativeIslandEntry | undefined {
    if (!record(value) || !text(value.id) || !text(value.title) || !text(value.projectId) || !text(value.chatId))
        return;
    if (value.kind !== 'chat' && value.kind !== 'subagent') return;
    if (value.engine !== undefined && !text(value.engine)) return;
    if (value.space !== undefined && !text(value.space)) return;
    if (!count(value.depth) || typeof value.ring !== 'boolean' || typeof value.live !== 'boolean') return;
    const tone = NATIVE_ISLAND_TONES.find(candidate => candidate === value.tone);
    if (!tone) return;
    const { progress } = value;
    if (progress !== undefined && (!record(progress) || !count(progress.completed) || !count(progress.total))) return;
    const autoAnswer = parseCountdown(value.autoAnswer);
    return {
        id: value.id,
        title: value.title,
        kind: value.kind,
        ...(value.engine !== undefined && { engine: value.engine }),
        depth: value.depth,
        ...(value.space !== undefined && { space: value.space }),
        tone,
        ring: value.ring,
        live: value.live,
        ...(autoAnswer && { autoAnswer }),
        ...(progress && { progress: { completed: progress.completed as number, total: progress.total as number } }),
        projectId: value.projectId,
        chatId: value.chatId,
    };
}

function parseIsland(value: unknown): NativeIslandGroup[] | undefined {
    if (!Array.isArray(value) || value.length > 8) return;
    const groups: NativeIslandGroup[] = [];
    for (const group of value) {
        if (!record(group) || !text(group.title) || typeof group.waiting !== 'boolean') return;
        if (!Array.isArray(group.entries) || group.entries.length > 8) return;
        const icon = group.icon === undefined ? undefined : parseGroupIcon(group.icon);
        if (group.icon !== undefined && !icon) return;
        if (group.iconDataUrl !== undefined && !isIconDataUrl(group.iconDataUrl)) return;
        const entries = group.entries.map(parseIslandEntry);
        if (!entries.every(entry => entry !== undefined)) return;
        groups.push({
            title: group.title,
            waiting: group.waiting,
            ...(icon && { icon }),
            ...(group.iconDataUrl !== undefined && { iconDataUrl: group.iconDataUrl }),
            entries,
        });
    }
    return groups;
}

export function parseNativeActivityNotification(value: unknown): NativeActivityNotification | undefined {
    if (!record(value) || !text(value.title) || !text(value.body) || !text(value.projectId) || !value.projectId) return;
    if (!text(value.chatId) || !value.chatId) return;
    if (value.runId !== undefined && (!text(value.runId) || !value.runId)) return;
    if (
        value.kind !== undefined &&
        value.kind !== 'completion' &&
        value.kind !== 'attention' &&
        value.kind !== 'failure'
    )
        return;
    if (value.projectName !== undefined && !text(value.projectName)) return;
    let projectIcon: NativeActivityGroupIcon | undefined;
    if (value.projectIcon !== undefined) {
        projectIcon = parseGroupIcon(value.projectIcon);
        if (!projectIcon) return;
    }
    if (value.projectIconDataUrl !== undefined && !isIconDataUrl(value.projectIconDataUrl)) return;
    const autoAnswer = value.kind === 'attention' ? parseCountdown(value.autoAnswer) : undefined;
    return {
        ...(value.kind !== undefined && { kind: value.kind }),
        title: value.title,
        body: value.body,
        ...(value.projectName !== undefined && { projectName: value.projectName }),
        ...(projectIcon && { projectIcon }),
        ...(value.projectIconDataUrl !== undefined && { projectIconDataUrl: value.projectIconDataUrl }),
        projectId: value.projectId,
        chatId: value.chatId,
        ...(value.runId !== undefined && { runId: value.runId }),
        ...(autoAnswer && { autoAnswer }),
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
        let icon: NativeActivityGroupIcon | undefined;
        if (group.icon !== undefined) {
            icon = parseGroupIcon(group.icon);
            if (!icon) return;
        }
        size += group.entries.length;
        if (size > 10000) return;
        const entries: NativeActivityEntry[] = [];
        for (const entry of group.entries) {
            if (!record(entry) || !text(entry.id) || !text(entry.title)) return;
            if (entry.kind !== undefined && entry.kind !== 'chat' && entry.kind !== 'subagent') return;
            if (entry.engine !== undefined && !text(entry.engine)) return;
            const target = parseNativeActivityTarget(entry.target);
            if (!target || target.projectId !== group.projectId) return;
            if (!Number.isSafeInteger(entry.depth) || (entry.depth as number) < 0 || (entry.depth as number) > 1000)
                return;
            if (['working', 'unread', 'attention', 'draft', 'context'].some(key => typeof entry[key] !== 'boolean'))
                return;
            const autoAnswer = entry.attention ? parseCountdown(entry.autoAnswer) : undefined;
            entries.push({
                id: entry.id,
                title: entry.title,
                ...(entry.kind !== undefined && { kind: entry.kind }),
                ...(entry.engine !== undefined && { engine: entry.engine }),
                target,
                depth: entry.depth as number,
                working: entry.working as boolean,
                unread: entry.unread as boolean,
                attention: entry.attention as boolean,
                ...(autoAnswer && { autoAnswer }),
                draft: entry.draft as boolean,
                context: entry.context as boolean,
            });
        }
        groups.push({ projectId: group.projectId, name: group.name, ...(icon && { icon }), entries });
    }
    const island = value.island === undefined ? undefined : parseIsland(value.island);
    if (value.island !== undefined && !island) return;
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
        ...(value.automatic === true && { automatic: true }),
        ...(island && { island }),
    };
}
