import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { PropertyPill } from './PropertyPill';
import { statusOptions } from './pickerOptions';
import { StatusIcon } from './status';

import type { TaskStatus } from '@clowdy/protocol';

export interface StatusPropertyProps {
    statusId: string;
    statuses: readonly TaskStatus[];
    /** Sets the status. Not called for the status the task has already. Without it the pill only shows the status. */
    onChange?: (statusId: string) => void;
}

/** The task's status as a pill with its icon, which opens the workflow's statuses. A status the workflow no longer has shows as "Unknown". */
export function StatusProperty({ statusId, statuses, onChange }: StatusPropertyProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const status = statuses.find(candidate => candidate.id === statusId);

    return (
        <>
            <PropertyPill
                ref={trigger}
                name="Status"
                text={status?.name ?? 'Unknown'}
                icon={status && <StatusIcon category={status.category} />}
                isStatic={!onChange}
                keepsText
                onPress={() => setAnchor(trigger.current)}
            />

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={statusOptions(statuses)}
                    selectedIds={[statusId]}
                    aria-label="Status"
                    placeholder="Change status…"
                    onPick={id => id !== statusId && onChange?.(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </>
    );
}
