import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Autopilot, Check, Gamepad } from '@clowdy/icons/14';

import { ComposerPill } from './ComposerPill';
import styles from './ModePicker.module.css';

import type { ChatMode } from '@clowdy/protocol';

const MODES = [
    {
        id: 'autopilot',
        label: 'Hands-off',
        description: 'Decides on its own and reports what it chose',
        icon: Autopilot,
    },
    {
        id: 'default',
        label: 'Hands-on',
        description: 'Settles decisions with you, then builds as agreed',
        icon: Gamepad,
    },
] as const;

export interface ModePickerProps {
    mode: ChatMode;
    /** The mode cannot change now (the orchestrator works, or the chat is being made): the pill stays and does not open. */
    isDisabled?: boolean;
    onPick: (mode: ChatMode) => void;
}

/** The pill at the end of the line under the message box that says how the orchestrator works, and opens the two modes with what each does. */
export function ModePicker({ mode, isDisabled, onPick }: ModePickerProps) {
    const selected = MODES.find(option => option.id === mode);
    const label = selected?.label ?? mode;
    const Icon = selected?.icon;

    return (
        <MenuTrigger>
            <ComposerPill isDisabled={isDisabled} aria-label={`Mode: ${label}`}>
                {Icon && <Icon className={styles.icon} />}
                <Text truncate>{label}</Text>
            </ComposerPill>
            <Popover className={styles.menu} placement="top" spacing="xs">
                <Menu
                    aria-label="How the orchestrator works"
                    className={styles.list}
                    size="sm"
                    selectionMode="single"
                    selectedKeys={[mode]}
                    disallowEmptySelection
                    onSelectionChange={keys => {
                        const next = keys === 'all' ? undefined : MODES.find(option => keys.has(option.id));

                        if (next && next.id !== mode) onPick(next.id);
                    }}
                >
                    {MODES.map(option => (
                        <MenuItem
                            key={option.id}
                            id={option.id}
                            className={styles.item}
                            text={option.label}
                            description={option.description}
                            icon={<option.icon className={styles.icon} />}
                            stacked
                            endAffix={mode === option.id ? <Check aria-hidden="true" /> : undefined}
                        />
                    ))}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}
