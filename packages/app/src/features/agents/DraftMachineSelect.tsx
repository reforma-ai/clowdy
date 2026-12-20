import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Check, Laptop, Server } from '@clowdy/icons/14';

import { thisComputerName } from '../remote/remoteView';
import { ChipTrigger } from './ChipTrigger';

import type { DaemonMachineChoice } from '../../stores/RootStore';

export interface DraftMachineSelectProps {
    choices: readonly DaemonMachineChoice[];
    selectedDaemonId: string;
    ensuring?: boolean;
    disabled?: boolean;
    disabledReason?: string;
    disableRemoteReason?: string;
    onPick: (choice: DaemonMachineChoice) => void;
}

function choiceLabel(choice: DaemonMachineChoice): string {
    return choice.isLocal ? thisComputerName() : choice.name;
}

/**
 * Selects which machine hosts a new chat and its worktree when a Space spans multiple machines.
 * Shows only when more than one machine is available or configured for the Space.
 */
export function DraftMachineSelect({
    choices,
    selectedDaemonId,
    ensuring = false,
    disabled = false,
    disabledReason,
    disableRemoteReason,
    onPick,
}: DraftMachineSelectProps) {
    const selected = choices.find(choice => choice.daemonId === selectedDaemonId) ?? choices[0];
    if (!selected) return null;

    const selectedLabel = choiceLabel(selected);
    const trigger = (
        <ChipTrigger
            icon={selected.isLocal ? <Laptop aria-hidden="true" /> : <Server aria-hidden="true" />}
            label={ensuring ? m.desktop_connecting_name({ name: selectedLabel }) : selectedLabel}
            aria-label={`Machine: ${selectedLabel}`}
            isDisabled={disabled || ensuring}
            disabledReason={disabledReason}
        />
    );

    if (disabled || ensuring) return trigger;

    return (
        <MenuTrigger>
            {trigger}
            <Popover placement="bottom start" spacing="xs" width={240}>
                <Menu
                    aria-label={m.desktop_conversation_machines()}
                    size="md"
                    selectionMode="single"
                    selectedKeys={[selected.daemonId]}
                    disallowEmptySelection
                    onSelectionChange={keys => {
                        const chosen =
                            keys === 'all' ? undefined : choices.find(candidate => keys.has(candidate.daemonId));
                        if (
                            chosen &&
                            chosen.online &&
                            chosen.status !== 'revoked' &&
                            (chosen.isLocal || !disableRemoteReason)
                        ) {
                            onPick(chosen);
                        }
                    }}
                >
                    {choices.map(choice => {
                        const remoteDisabled = !choice.isLocal ? disableRemoteReason : undefined;
                        const unavailable = !choice.online || choice.status === 'revoked' || Boolean(remoteDisabled);
                        const description =
                            choice.status === 'revoked'
                                ? m.desktop_conversation_workspace_access_was_revoked()
                                : !choice.online
                                  ? m.desktop_conversation_offline()
                                  : remoteDisabled;
                        return (
                            <MenuItem
                                key={choice.daemonId}
                                id={choice.daemonId}
                                text={choiceLabel(choice)}
                                icon={choice.isLocal ? <Laptop /> : <Server />}
                                isDisabled={unavailable}
                                endAffix={
                                    choice.daemonId === selected.daemonId ? <Check aria-hidden="true" /> : undefined
                                }
                                {...(description && {
                                    description,
                                    stacked: true,
                                    'data-align': 'center',
                                })}
                            />
                        );
                    })}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}
