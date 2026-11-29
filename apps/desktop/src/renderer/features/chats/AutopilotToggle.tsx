import { Button } from '@clowdy/components/Button';
import { Autopilot } from '@clowdy/icons/14';

import styles from './AutopilotToggle.module.css';

import type { ChatMode } from '@clowdy/protocol';

export interface AutopilotToggleProps {
    mode: ChatMode;
    /** The orchestrator works: a change applies from its next message, which the tooltip adds to what Autopilot is. */
    appliesLater?: boolean;
    /** The mode cannot change now (the chat is being made): the toggle stays as it is. */
    isDisabled?: boolean;
    onChange: (mode: ChatMode) => void;
}

/**
 * The pill at the end of the row under the message box that says how the orchestrator works, and flips it when pressed: the icon, Autopilot and On or Off.
 * On, it decides on its own and reports what it chose (`autopilot`); off, it settles the significant decisions with the person, then builds as agreed
 * (`default`). On is green; off is gray and mutes the whole pill. Its tooltip says what each of the two does, since the pill gives only the name.
 */
export function AutopilotToggle({ mode, appliesLater, isDisabled, onChange }: AutopilotToggleProps) {
    const on = mode === 'autopilot';

    return (
        <Button
            size="sm"
            variant="filling"
            rounded
            className={styles.toggle}
            aria-label="Autopilot"
            aria-pressed={on}
            tooltip={
                <>
                    <div>On: decides on its own and reports what it chose</div>
                    <div>Off: settles decisions with you, then builds as agreed</div>
                    {appliesLater && <div>A change applies from the next message</div>}
                </>
            }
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
