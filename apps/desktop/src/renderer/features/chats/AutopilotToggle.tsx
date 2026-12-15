import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Autopilot, ChevronDown } from '@clowdy/icons/14';
import { type AutopilotPolicy, toggleAutopilotPolicy } from '@clowdy/protocol';

import { type AutopilotGitContext, AutopilotPopover } from './AutopilotPopover';
import styles from './AutopilotToggle.module.css';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export interface AutopilotToggleProps {
    policy: AutopilotPolicy;
    /** The orchestrator works: a change applies from its next message, which the tooltip adds to what Autopilot is. */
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
 * Compact two-zone split pill under the composer: left icon toggles Off <-> the chat's last configured Autopilot preset,
 * right shows `Off` / `Safe` / `Full` with a chevron to open the Autopilot configuration popover.
 */
export function AutopilotToggle({
    policy,
    appliesLater,
    isDisabled,
    gitContext,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
    onChange,
}: AutopilotToggleProps) {
    const on = policy.level !== 'off';
    const name = m.desktop_conversation_autopilot();
    const statusLabel =
        policy.level === 'full'
            ? m.desktop_autopilot_full()
            : policy.level === 'safe'
              ? m.desktop_autopilot_safe()
              : m.desktop_conversation_off();

    return (
        <div className={styles.group} data-level={policy.level}>
            <Button
                size="sm"
                variant="filling"
                rounded
                className={styles.toggle}
                aria-label={name}
                aria-pressed={on}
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
                isDisabled={isDisabled}
                onPress={() => onChange(toggleAutopilotPolicy(policy))}
            >
                <Autopilot aria-hidden="true" className={styles.icon} />
            </Button>
            <span aria-hidden="true" className={styles.divider} />
            <PopoverTrigger>
                <Button
                    size="sm"
                    variant="filling"
                    rounded
                    className={styles.statusButton}
                    contentClassName={styles.statusContent}
                    aria-label={m.desktop_autopilot_configure_aria()}
                    isDisabled={isDisabled}
                >
                    <span className={styles.value}>{statusLabel}</span>
                    <ChevronDown size={10} aria-hidden="true" className={styles.chevron} />
                </Button>
                <Popover
                    placement="top end"
                    spacing="none"
                    isNonModal
                    shouldCloseOnInteractOutside={element => !element.closest('[data-autopilot-submenu]')}
                >
                    <AutopilotPopover
                        policy={policy}
                        onChange={onChange}
                        gitContext={gitContext}
                        projectId={projectId}
                        place={place}
                        isWorktree={isWorktree}
                        onConfigureRole={onConfigureRole}
                    />
                </Popover>
            </PopoverTrigger>
        </div>
    );
}
