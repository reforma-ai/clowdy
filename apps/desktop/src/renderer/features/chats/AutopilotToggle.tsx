import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Autopilot } from '@clowdy/icons/14';

import styles from './AutopilotToggle.module.css';

import type { ChatMode } from '@clowdy/protocol';

export interface AutopilotToggleProps {
    mode: ChatMode;
    /** The mode cannot change now (the orchestrator works, or the chat is being made): the toggle stays as it is. */
    isDisabled?: boolean;
    onChange: (mode: ChatMode) => void;
}

/**
 * The toggle at the end of the line under the message box that says how the orchestrator works: on, it decides on its own and reports what it chose
 * (`autopilot`); off, it settles the significant decisions with the person, then builds as agreed (`default`).
 */
export function AutopilotToggle({ mode, isDisabled, onChange }: AutopilotToggleProps) {
    return (
        <Switch
            size="sm"
            className={styles.toggle}
            isDisabled={isDisabled}
            isSelected={mode === 'autopilot'}
            onChange={on => onChange(on ? 'autopilot' : 'default')}
        >
            <span className={styles.label}>
                <Autopilot aria-hidden="true" className={styles.icon} />
                <Text truncate>Autopilot</Text>
            </span>
        </Switch>
    );
}
