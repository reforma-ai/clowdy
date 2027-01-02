import * as m from '@clowdy/i18n/messages';
import { useRef, useState } from 'react';

import { type PickerOption, PickerPopover } from '../../shared/PickerPopover';
import { PropertyPill } from './PropertyPill';
import {
    ESTIMATE_NAMES,
    EstimateIcon,
    estimateOptions,
    NO_VALUE,
    PRIORITY_NAMES,
    PriorityIcon,
    priorityOptions,
} from './taskPriority';

import type { TaskEstimate, TaskPriority } from '@clowdy/protocol';
import type { ReactNode } from 'react';

interface ChoicePropertyProps<Value extends string> {
    name: string;
    value: Value | undefined;
    /** What the pill says for a value. */
    text: (value: Value) => string;
    icon: ReactNode;
    options: PickerOption[];
    placeholder: string;
    /** Sets the value, `null` for none. Not called for the value it has already. Without it the pill only shows the value. */
    onChange?: (value: Value | null) => void;
}

/** A property with a few fixed values and "none": a pill that says the value, or the property's name in the muted tone, and opens the values in a picker. */
function ChoiceProperty<Value extends string>({
    name,
    value,
    text,
    icon,
    options,
    placeholder,
    onChange,
}: ChoicePropertyProps<Value>) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);

    const pick = (id: string) => {
        const next = id === NO_VALUE ? null : (id as Value);

        if (next !== (value ?? null)) onChange?.(next);
    };

    return (
        <>
            <PropertyPill
                ref={trigger}
                name={name}
                text={value === undefined ? name : text(value)}
                spoken={value === undefined ? m.desktop_workspace_none() : undefined}
                icon={icon}
                isEmpty={value === undefined}
                isStatic={!onChange}
                onPress={() => setAnchor(trigger.current)}
            />

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={options}
                    selectedIds={[value ?? NO_VALUE]}
                    aria-label={name}
                    placeholder={placeholder}
                    onPick={pick}
                    onClose={() => setAnchor(null)}
                />
            )}
        </>
    );
}

export interface PriorityPropertyProps {
    priority: TaskPriority | undefined;
    onChange?: (priority: TaskPriority | null) => void;
}

/** How urgent the task is, as a pill with the priority's mark; its picker takes the keys 0 (none) to 4 (Low). */
export function PriorityProperty({ priority, onChange }: PriorityPropertyProps) {
    return (
        <ChoiceProperty
            name={m.desktop_workspace_priority()}
            value={priority}
            text={value => PRIORITY_NAMES[value]}
            icon={<PriorityIcon priority={priority} />}
            options={priorityOptions()}
            placeholder={m.desktop_workspace_set_priority()}
            onChange={onChange}
        />
    );
}

export interface EstimatePropertyProps {
    estimate: TaskEstimate | undefined;
    onChange?: (estimate: TaskEstimate | null) => void;
}

/** How big the task is, XS to XL, as a pill that opens the sizes. */
export function EstimateProperty({ estimate, onChange }: EstimatePropertyProps) {
    return (
        <ChoiceProperty
            name={m.desktop_workspace_estimate()}
            value={estimate}
            text={value => ESTIMATE_NAMES[value]}
            icon={<EstimateIcon />}
            options={estimateOptions()}
            placeholder={m.desktop_workspace_set_estimate()}
            onChange={onChange}
        />
    );
}
