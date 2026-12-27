import type { Project } from '@clowdy/protocol';
import type { ActivityEntry } from '../stores/ActivityStore';
import type { RootStore } from '../stores/RootStore';

export interface ActivitySection {
    project: Project;
    /** What waits for the user, shown above all the Spaces. */
    waiting: ActivityEntry[];
    rest: ActivityEntry[];
}

/** The Spaces with something to show, in the order of the navigation. */
export function activitySections(root: RootStore): ActivitySection[] {
    const spaces = root.activity.spaces;
    return (root.navigationProjects ?? root.projects).flatMap(project => {
        const space = spaces.find(candidate => candidate.projectId === project.id);
        return space?.entries.length ? [{ project, ...splitWaitingEntries(space.entries) }] : [];
    });
}

/**
 * Parts a Space's tree of entries (parents before their children) into the ones that wait for the user and the rest.
 * A parent shown only as context stays while something is left inside it, and a row whose parent moved out takes its place.
 */
export function splitWaitingEntries(entries: readonly ActivityEntry[]): Omit<ActivitySection, 'project'> {
    return {
        waiting: entries.filter(entry => entry.attention).map(entry => ({ ...entry, depth: 0 })),
        rest: keepEntries(
            entries,
            (entry, index) => !entry.attention && (!entry.context || hasRestInside(entries, index))
        ),
    };
}

/** The kept rows of a tree, each indented under the nearest ancestor that is kept too. */
export function keepEntries(
    entries: readonly ActivityEntry[],
    isKept: (entry: ActivityEntry, index: number) => boolean
): ActivityEntry[] {
    const ancestors: Array<{ depth: number; kept: boolean }> = [];

    return entries.flatMap((entry, index) => {
        const depth = entry.depth ?? 0;
        while (ancestors.length > 0 && ancestors[ancestors.length - 1].depth >= depth) ancestors.pop();

        const level = ancestors.filter(ancestor => ancestor.kept).length;
        const kept = isKept(entry, index);
        ancestors.push({ depth, kept });

        return kept ? [{ ...entry, depth: level }] : [];
    });
}

function hasRestInside(entries: readonly ActivityEntry[], index: number): boolean {
    const depth = entries[index].depth ?? 0;
    for (const entry of entries.slice(index + 1)) {
        if ((entry.depth ?? 0) <= depth) return false;
        if (!entry.context && !entry.attention) return true;
    }
    return false;
}
