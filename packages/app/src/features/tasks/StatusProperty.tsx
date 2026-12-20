import { Spinner } from '@clowdy/components/Spinner';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { PropertyPill } from './PropertyPill';
import { statusOptions } from './pickerOptions';
import { StatusIcon } from './status';

import type { TaskStatus } from '@clowdy/protocol';

export interface StatusPropertyProps {
    statusId: string;
    statuses: readonly TaskStatus[];
    syncing?: boolean;
    /** Sets the status. Not called for the status the task has already. Without it the pill only shows the status. */
    onChange?: (statusId: string) => void;
}

/** The task's status as a pill with its icon, which opens the workflow's statuses. A status the workflow no longer has shows as "Unknown". */
export function StatusProperty({ statusId, statuses, syncing = false, onChange }: StatusPropertyProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const status = statuses.find(candidate => candidate.id === statusId);

    useEffect(() => {
        if (syncing) setAnchor(null);
    }, [syncing]);

    return (
        <>
            <PropertyPill
                ref={trigger}
                name={syncing ? m.desktop_workspace_syncing() : m.desktop_workspace_status()}
                text={status?.name ?? m.desktop_conversation_unknown()}
                icon={syncing ? <Spinner size="xs" /> : status && <StatusIcon category={status.category} />}
                isDisabled={syncing}
                isStatic={!onChange}
                keepsText
                onPress={() => setAnchor(trigger.current)}
            />

            {anchor && !syncing && (
                <PickerPopover
                    anchor={anchor}
                    options={statusOptions(statuses)}
                    selectedIds={[statusId]}
                    aria-label={m.desktop_workspace_status()}
                    placeholder={m.desktop_workspace_change_status()}
                    onPick={id => id !== statusId && onChange?.(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </>
    );
}
