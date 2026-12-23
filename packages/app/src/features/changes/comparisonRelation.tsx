import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { messageWithPart } from '../../shared/messageWithPart';
import { commitsWords } from './changesActions';

function comparisonCount(direction: 'ahead' | 'behind', count: number, value: number | string = count) {
    const text =
        direction === 'ahead'
            ? m.desktop_workspace_comparison_count_ahead({ count: value })
            : m.desktop_workspace_comparison_count_behind({ count: value });
    const color = count > 0 ? (direction === 'ahead' ? 'success' : 'warning') : 'inherit';
    return { text, content: <Text color={color}>{text}</Text> };
}

export function comparisonCounts(ahead: number, behind: number) {
    const aheadCount = comparisonCount('ahead', ahead);
    const behindCount = comparisonCount('behind', behind);
    return {
        text: `${aheadCount.text}, ${behindCount.text}`,
        content: (
            <>
                {aheadCount.content}
                {', '}
                {behindCount.content}
            </>
        ),
    };
}

/** The sidebar's sentence around the counts, with the same wording for its accessible description. */
export function comparisonRelation(ahead: number, behind: number) {
    if (ahead <= 0 && behind <= 0) return undefined;

    const diverged = ahead > 0 && behind > 0;
    const counts = diverged
        ? comparisonCounts(ahead, behind)
        : ahead > 0
          ? comparisonCount('ahead', ahead, commitsWords(ahead))
          : comparisonCount('behind', behind, commitsWords(behind));
    const format = diverged
        ? m.desktop_workspace_comparison_relation_diverged
        : ahead > 0
          ? m.desktop_workspace_comparison_relation_ahead
          : m.desktop_workspace_comparison_relation_behind;

    return {
        text: format({ relation: counts.text }),
        content: messageWithPart(relation => format({ relation }), counts.content),
    };
}
