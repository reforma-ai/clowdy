import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Autopilot, ChevronDown } from '@clowdy/icons/14';
import { type AutopilotPolicy, toggleAutopilotPolicy } from '@clowdy/protocol';
import { useRef, useState } from 'react';

import { type AutopilotGitContext, AutopilotPopover } from './AutopilotPopover';
import styles from './AutopilotToggle.module.css';
import { writeCustomAutopilotPreset } from './chatModeMemory';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export interface AutopilotToggleProps {
    policy: AutopilotPolicy;
    /** Optional global custom preset override (defaults to local storage). */
    customPreset?: AutopilotPolicy;
    /** The orchestrator works: a change applies from its next message, which the tooltip and popover note. */
    appliesLater?: boolean;
    /** The mode cannot change now (the chat is being made): the toggle stays as it is. */
    isDisabled?: boolean;
    gitContext?: AutopilotGitContext;
    projectId?: ProjectId;
    place?: Place;
    isWorktree?: boolean;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
    onChange: (policy: AutopilotPolicy) => void;
}

/**
 * Single pill button under the composer showing `Off` / `Safe` / `Full` / `Custom` and opening the Autopilot configuration popover.
 * Cmd+Click (or Ctrl+Click) quickly toggles Off <-> the chat's last active Autopilot preset without opening the popover.
 */
export function AutopilotToggle({
    policy,
    customPreset,
    appliesLater,
    isDisabled,
    gitContext,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
    onChange,
}: AutopilotToggleProps) {
    const [isOpen, setIsOpen] = useState(false);
    const quickToggleRef = useRef(false);
    const name = m.desktop_conversation_autopilot();
    const statusLabel =
        policy.level === 'full'
            ? m.desktop_autopilot_full()
            : policy.level === 'custom'
              ? m.desktop_autopilot_custom()
              : policy.level === 'safe'
                ? m.desktop_autopilot_safe()
                : m.desktop_conversation_off();

    const emitChange = (next: AutopilotPolicy) => {
        if (next.level === 'custom') {
            writeCustomAutopilotPreset(next);
        }
        onChange(next);
    };

    return (
        <PopoverTrigger
            isOpen={isOpen}
            onOpenChange={nextOpen => {
                if (quickToggleRef.current) {
                    quickToggleRef.current = false;
                    setIsOpen(false);
                    emitChange(toggleAutopilotPolicy(policy));
                    return;
                }
                setIsOpen(nextOpen);
            }}
        >
            <Button
                size="sm"
                variant="filling"
                rounded
                className={styles.pill}
                contentClassName={styles.content}
                data-level={policy.level}
                aria-label={name}
                tooltip={
                    <>
                        <div>{m.desktop_autopilot_help()}</div>
                        <div>
                            {m.desktop_conversation_it_reports_what_it_chose_and_stops_only_when_it_needs_something_from_you()}
                        </div>
                        {appliesLater && <div>{m.desktop_conversation_a_change_applies_from_the_next_message()}</div>}
                    </>
                }
                tooltipPlacement="top"
                tooltipDisabled={isOpen}
                isDisabled={isDisabled}
                onPointerDownCapture={event => {
                    quickToggleRef.current = event.metaKey || event.ctrlKey;
                }}
                onClickCapture={event => {
                    quickToggleRef.current = event.metaKey || event.ctrlKey;
                }}
            >
                <Autopilot aria-hidden="true" className={styles.icon} />
                <span className={styles.value}>{statusLabel}</span>
                <ChevronDown size={10} aria-hidden="true" className={styles.chevron} />
            </Button>
            <Popover
                placement="top end"
                spacing="xl"
                className={styles.popover}
                shouldCloseOnInteractOutside={element =>
                    !element.closest('[data-autopilot-submenu], [role="listbox"], [role="menu"]')
                }
            >
                <AutopilotPopover
                    policy={policy}
                    customPreset={customPreset}
                    appliesLater={appliesLater}
                    onChange={emitChange}
                    gitContext={gitContext}
                    projectId={projectId}
                    place={place}
                    isWorktree={isWorktree}
                    onConfigureRole={onConfigureRole}
                />
            </Popover>
        </PopoverTrigger>
    );
}
