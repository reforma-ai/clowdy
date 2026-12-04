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
                  : 'Unavailable'
              : base.state === 'no_merge_base'
                ? `${baseDisplayName(base.name)}, no shared history`
                : 'Unavailable';
    const selectable = facts !== undefined && !facts.changingBase;

    return (
        <SummaryRow
            icon={<MergeBase aria-hidden="true" />}
            detail={facts?.changingBase ? 'Changing base' : label}
            pressLabel={selectable ? `Comparison base ${label}` : undefined}
            pressRef={anchor}
            tooltip="Branch commits and changes in Info and Changes are measured from where this branch diverged from the selected base"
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
            Comparison base
        </SummaryRow>
    );
}
