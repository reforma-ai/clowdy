import * as m from '@clowdy/i18n/messages';

import { activityRowStatus } from '../../shell/activityRowStatus';
import { type ActivitySection, activitySections, keepEntries } from '../../shell/activitySections';
import { projectGroupIcon } from './nativeActivity';
import { observedProjectIconDataUrl } from './projectIconPng';

import type { NativeIslandEntry, NativeIslandGroup } from '../../bridge/nativeActivity';
import type { ActivityEntry } from '../../stores/ActivityStore';
import type { RootStore } from '../../stores/RootStore';

/** Apple cuts an expanded Live Activity at about 160 pt. These are the heights in `ActivityList.swift`. */
const MAX_HEIGHT = 160;
const ROW_HEIGHT = 26;
const HEADING_HEIGHT = 22;
const GROUP_GAP = 11;
/** ActivityKit refuses a state over 4 KB, so long titles are cut and rows give way before the limit. */
const MAX_BYTES = 3000;
const MAX_TITLE = 64;

/** Cuts between characters: half an emoji is a string the widget cannot decode. */
function clip(title: string): string {
    const characters = [...title];
    return characters.length > MAX_TITLE
        ? `${characters
              .slice(0, MAX_TITLE - 1)
              .join('')
              .trimEnd()}…`
        : title;
}

/** The rows of the activity dropdown that matter most, grouped the same way, in the little room the Dynamic Island has. */
export function islandGroups(root: RootStore): NativeIslandGroup[] {
    const sections = activitySections(root);
    const candidates = sections
        .flatMap(section => [
            ...section.waiting.map(entry => ({ entry, group: 'waiting', rank: 0 })),
            ...section.rest
                .filter(entry => !entry.draftOnly)
                .map(entry => ({ entry, group: section.project.id, rank: rankOf(root, entry) })),
        ])
        .sort((a, b) => a.rank - b.rank);

    const picked: typeof candidates = [];
    for (const candidate of candidates) {
        if (heightOf([...picked, candidate]) <= MAX_HEIGHT) picked.push(candidate);
    }

    for (;;) {
        const groups = groupsOf(root, sections, new Set(picked.map(({ entry }) => entry.id)));
        if (picked.length <= 1 || new TextEncoder().encode(JSON.stringify(groups)).length <= MAX_BYTES)
            return withPictures(root, sections, groups);
        picked.pop();
    }
}

function rankOf(root: RootStore, entry: ActivityEntry): number {
    const { tone, ring } = activityRowStatus(entry, root.activity);
    if (tone === 'danger' || tone === 'warning') return 1;
    return ring ? 3 : 2;
}

function heightOf(rows: ReadonlyArray<{ group: string }>): number {
    const groups = new Set(rows.map(row => row.group)).size;
    return rows.length * ROW_HEIGHT + groups * HEADING_HEIGHT + (groups - 1) * GROUP_GAP;
}

function groupsOf(root: RootStore, sections: ActivitySection[], picked: ReadonlySet<string>): NativeIslandGroup[] {
    const row = (projectId: string, entry: ActivityEntry, space?: string): NativeIslandEntry => {
        const { tone, ring, live, progress, autoAnswer } = activityRowStatus(entry, root.activity);
        return {
            id: entry.id,
            title: clip(entry.title),
            kind: entry.kind,
            ...(entry.engine !== undefined && { engine: entry.engine }),
            depth: entry.depth ?? 0,
            ...(space !== undefined && { space: clip(space) }),
            tone,
            ring,
            live,
            ...(autoAnswer && { autoAnswer: { from: autoAnswer.from, at: autoAnswer.at } }),
            ...(progress && { progress: { completed: progress.completed, total: progress.total } }),
            projectId,
            chatId: entry.chatId,
        };
    };
    const waiting = sections.flatMap(({ project, waiting }) =>
        waiting.filter(entry => picked.has(entry.id)).map(entry => row(project.id, entry, project.name))
    );
    const spaces = sections.map(({ project, rest }) => ({
        title: clip(project.name),
        waiting: false,
        icon: projectGroupIcon(root, project),
        entries: keepEntries(rest, entry => picked.has(entry.id)).map(entry => row(project.id, entry)),
    }));

    return [{ title: m.desktop_settings_activity_need_attention(), waiting: true, entries: waiting }, ...spaces].filter(
        group => group.entries.length > 0
    );
}

/** The pictures go to the widget as files. Only their short paths count towards the state, within the room left by `MAX_BYTES`. */
function withPictures(root: RootStore, sections: ActivitySection[], groups: NativeIslandGroup[]): NativeIslandGroup[] {
    return groups.map(group => {
        const project =
            !group.waiting && sections.find(({ project }) => project.id === group.entries[0].projectId)?.project;
        const iconDataUrl = project ? observedProjectIconDataUrl(root.projectIcons.src(project)) : undefined;
        return iconDataUrl ? { ...group, iconDataUrl } : group;
    });
}
