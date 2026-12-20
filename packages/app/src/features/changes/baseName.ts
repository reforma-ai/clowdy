import * as m from '@clowdy/i18n/messages';

import type { GitBase } from '@clowdy/protocol';

const REMOTE_PREFIX = 'origin/';

/**
 * A base as the window says it. Git writes the branches of the remote as `origin/main`, but the window makes no difference between a branch and its copy on origin, so every place
 * that names a base says `main`. The ref itself (what is sent to the daemon) stays as git writes it.
 */
export const baseDisplayName = (name: string): string =>
    name.startsWith(REMOTE_PREFIX) ? name.slice(REMOTE_PREFIX.length) : name;

/** Human-readable label for a place's comparison base across sidebar and remote menu. */
export function comparisonBaseLabel(base: GitBase | undefined, loading: boolean): string {
    const selectedBase = base && 'name' in base ? base.name : undefined;
    if (!base && loading) return m.desktop_workspace_loading();
    if (base?.state === 'no_base' && selectedBase) {
        return m.desktop_name_unavailable({ name: baseDisplayName(selectedBase) });
    }
    if (base?.state === 'no_merge_base') {
        return m.desktop_workspace_no_common_history({ name: baseDisplayName(base.name) });
    }
    if (selectedBase !== undefined) return baseDisplayName(selectedBase);
    return m.desktop_workspace_unavailable();
}
