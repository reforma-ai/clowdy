import { Button } from '@clowdy/components/Button';
import { Autopilot } from '@clowdy/icons/14';

import styles from './AutopilotToggle.module.css';

import type { ChatMode } from '@clowdy/protocol';

export interface AutopilotToggleProps {
    mode: ChatMode;
    /** What a tooltip says of the line, when there is something to tell: the change takes effect later. */
    hint?: string;
    /** The mode cannot change now (the chat is being made): the toggle stays as it is. */
    isDisabled?: boolean;
    onChange: (mode: ChatMode) => void;
}

/**
 * The line at the end of the row under the message box that says how the orchestrator works, and flips it when pressed: the icon, Autopilot and On or Off.
 * On, it decides on its own and reports what it chose (`autopilot`); off, it settles the significant decisions with the person, then builds as agreed
 * (`default`). On is green; off is gray and mutes the whole line.
 */
export function AutopilotToggle({ mode, hint, isDisabled, onChange }: AutopilotToggleProps) {
    const on = mode === 'autopilot';

    return (
        <Button
            size="sm"
            variant="transparent"
            className={styles.toggle}
            aria-label="Autopilot"
            aria-pressed={on}
            tooltip={hint}
            tooltipPlacement="top"
            isDisabled={isDisabled}
            onPress={() => onChange(on ? 'default' : 'autopilot')}
        >
            <span className={styles.name}>
                <Autopilot aria-hidden="true" className={styles.icon} />
                Autopilot
            </span>
            <span className={styles.value}>{on ? 'On' : 'Off'}</span>
        </Button>
    );
}
