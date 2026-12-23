import * as m from '@clowdy/i18n/messages';

import { commitsWords } from './changesActions';

export function comparisonCounts(ahead: number, behind: number) {
    const aheadCount = m.desktop_workspace_comparison_count_ahead({ count: ahead });
    const behindCount = m.desktop_workspace_comparison_count_behind({ count: behind });

    return `${aheadCount}, ${behindCount}`;
}

/** The sidebar's sentence around the counts, with the same wording for its accessible description. */
export function comparisonRelation(ahead: number, behind: number) {
    if (ahead > 0 && behind > 0)
        return m.desktop_workspace_comparison_relation_diverged({ relation: comparisonCounts(ahead, behind) });

    if (ahead > 0)
        return m.desktop_workspace_comparison_relation_ahead({
            relation: m.desktop_workspace_comparison_count_ahead({ count: commitsWords(ahead) }),
        });

    if (behind > 0)
        return m.desktop_workspace_comparison_relation_behind({
            relation: m.desktop_workspace_comparison_count_behind({ count: commitsWords(behind) }),
        });

    return undefined;
}
