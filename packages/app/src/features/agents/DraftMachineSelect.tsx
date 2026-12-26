import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import * as m from '@clowdy/i18n/messages';
import { Check, Laptop, Server } from '@clowdy/icons/14';

import { thisComputerName } from '../remote/remoteView';
import { ChipTrigger } from './ChipTrigger';

import type { DaemonMachineChoice } from '../../stores/RootStore';

export interface DraftMachineSelectProps {
    choices: readonly DaemonMachineChoice[];
    selectedDaemonId: string;
    ensuring?: boolean;
    ensuringDaemonId?: string | null;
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
    ensuringDaemonId,
    disabled = false,
    disabledReason,
    disableRemoteReason,
    onPick,
}: DraftMachineSelectProps) {
    const selected = choices.find(choice => choice.daemonId === selectedDaemonId) ?? choices[0];
    if (!selected) return null;

    const isEnsuring = Boolean(ensuring || ensuringDaemonId);
    const displayed = (ensuringDaemonId && choices.find(choice => choice.daemonId === ensuringDaemonId)) || selected;
    const displayedLabel = choiceLabel(displayed);
    const trigger = (
        <ChipTrigger
            icon={
                isEnsuring ? (
                    <Spinner size="xxs" aria-hidden="true" />
                ) : displayed.isLocal ? (
                    <Laptop aria-hidden="true" />
                ) : (
                    <Server aria-hidden="true" />
                )
            }
            label={displayedLabel}
            aria-label={isEnsuring ? m.desktop_connecting_name({ name: displayedLabel }) : `Machine: ${displayedLabel}`}
            isDisabled={disabled}
            disabledReason={disabledReason}
        />
    );

    if (disabled) return trigger;

    return (
        <MenuTrigger>
            {trigger}
            <Popover placement="bottom start" spacing="xs" width={240}>
                <Menu
                    aria-label={m.desktop_conversation_machines()}
                    size="md"
                    selectionMode="single"
                    selectedKeys={[displayed.daemonId]}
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
                        const choiceEnsuring = Boolean(ensuringDaemonId && choice.daemonId === ensuringDaemonId);
                        const description =
                            choice.status === 'revoked'
                                ? m.desktop_conversation_workspace_access_was_revoked()
                                : !choice.online
                                  ? m.desktop_conversation_offline()
                                  : (remoteDisabled ??
                                    (choiceEnsuring ? m.desktop_conversation_preparing_folder() : undefined));
                        return (
                            <MenuItem
                                key={choice.daemonId}
                                id={choice.daemonId}
                                text={choiceLabel(choice)}
                                icon={choice.isLocal ? <Laptop /> : <Server />}
                                isDisabled={unavailable}
                                endAffix={
                                    choiceEnsuring ? (
                                        <Spinner size="xxs" aria-hidden="true" />
                                    ) : choice.daemonId === displayed.daemonId ? (
                                        <Check aria-hidden="true" />
                                    ) : undefined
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
