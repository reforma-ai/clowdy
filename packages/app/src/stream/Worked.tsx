import { Button } from '@clowdy/components/Button';
import {
    Collapsible,
    CollapsibleMotionContent,
    CollapsibleTrigger,
    useCollapsible,
} from '@clowdy/components/Collapsible';
import { ChevronDown } from '@clowdy/icons/8';
import { cn } from '@clowdy/lib';

import styles from './Worked.module.css';

import type { ReactNode } from 'react';

function WorkedTrigger({ label, icon }: { label: string; icon?: ReactNode }) {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger asChild>
            <Button type="button" variant="inline" color="secondary" className={styles.trigger} truncate>
                {icon}
                <span className={styles.label}>{label}</span>
                <ChevronDown className={cn('chevron', 'next')} aria-expanded={state.isExpanded} aria-hidden />
            </Button>
        </CollapsibleTrigger>
    );
}

/** The closed panel stays out of the page until it is opened. */
function WorkedPanel({ children, ruled }: { children: ReactNode; ruled?: boolean }) {
    return (
        <CollapsibleMotionContent className={styles.collapse}>
            <div className={cn(styles.panel, ruled && styles.ruled)}>{children}</div>
        </CollapsibleMotionContent>
    );
}

export interface WorkedProps {
    /** "Worked for 2m 5s". */
    label: string;
    icon?: ReactNode;
    /** Controls beside the label stay outside the disclosure trigger. */
    trailing?: ReactNode;
    /** What was done, drawn the way the stream draws it when it is open. */
    children: ReactNode;
    /** Open or closed, when controlled by the caller. Defaults to closed. */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** What is inside is set on a plate, a rounded tile a shade under the page (`ToolGroup`): it is a part of the work above, not a turn of its own. */
    ruled?: boolean;
    /** Turn marker id when this folded block opens a turn (such as a folded thread notice), so `TurnRail` can scroll to it. */
    turn?: string;
}

/** The work of a finished turn behind one line; the answer it led to stays outside. A run of tool calls is folded the same way (`ToolGroup`). */
export function Worked({ label, icon, children, open, onOpenChange, ruled, trailing, turn }: WorkedProps) {
    return (
        <Collapsible
            className={cn(styles.worked, ruled && styles.activity)}
            defaultOpen={false}
            open={open}
            onOpenChange={onOpenChange}
            data-turn={turn}
        >
            {trailing ? (
                <div className={styles.heading}>
                    <WorkedTrigger label={label} icon={icon} />
                    {trailing}
                </div>
            ) : (
                <WorkedTrigger label={label} icon={icon} />
            )}
            <WorkedPanel ruled={ruled}>{children}</WorkedPanel>
        </Collapsible>
    );
}
