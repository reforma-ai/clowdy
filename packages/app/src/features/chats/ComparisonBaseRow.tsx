import * as m from '@clowdy/i18n/messages';
import { MergeBase } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import { baseDisplayName } from '../changes/baseName';
import { ComparisonBasePicker } from '../changes/ComparisonBasePicker';
import { changeComparisonBase } from '../changes/changeComparisonBase';
import { ChangesItem as SummaryRow } from './ChangesItem';

import type { GitBase } from '@clowdy/protocol';
import type { PlaceFacts } from '../changes/gitFacts';

/** The comparison base of the current checkout or worktree. */
export function ComparisonBaseRow({ base, facts }: { base: GitBase; facts: PlaceFacts | undefined }) {
    const anchor = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const root = useRootStore();
    const selected = 'name' in base ? base.name : undefined;
    const label =
        base.state === 'ready'
            ? baseDisplayName(base.name)
            : base.state === 'no_base'
              ? base.name
                  ? `${baseDisplayName(base.name)} unavailable`
                  : m.desktop_conversation_unavailable()
              : base.state === 'no_merge_base'
                ? `${baseDisplayName(base.name)}, no shared history`
                : m.desktop_conversation_unavailable();
    const selectable = facts !== undefined && !facts.changingBase;

    return (
        <SummaryRow
            icon={<MergeBase aria-hidden="true" />}
            detail={facts?.changingBase ? m.desktop_conversation_changing_base() : label}
            pressLabel={selectable ? `Comparison base ${label}` : undefined}
            pressRef={anchor}
            tooltip={m.desktop_conversation_branch_commits_and_changes_in_info_and_changes_are_measured_from_where_this_branch_diverged_from_the_selected_base()}
            tooltipDisabled={open}
            onPress={selectable ? () => setOpen(true) : undefined}
            after={
                open &&
                selectable && (
                    <ComparisonBasePicker
                        facts={facts}
                        selected={selected}
                        anchor={anchor.current}
                        onPick={choice => {
                            setOpen(false);
                            void changeComparisonBase(root, facts, choice);
                        }}
                        onClose={() => setOpen(false)}
                    />
                )
            }
        >
            {m.desktop_workspace_comparison_base()}
        </SummaryRow>
    );
}
