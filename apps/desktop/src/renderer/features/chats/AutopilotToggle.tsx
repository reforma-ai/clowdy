import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Autopilot, ChevronDown } from '@clowdy/icons/14';
import {
    type AutopilotLevelProfiles,
    type AutopilotPolicy,
    preferencesFromAutopilotPolicy,
    toggleAutopilotPolicy,
} from '@clowdy/protocol';
import { useRef, useState } from 'react';

import { type AutopilotGitContext, AutopilotPopover } from './AutopilotPopover';
import styles from './AutopilotToggle.module.css';
import { autopilotLevelLabel, formatAutopilotPolicySummary } from './autopilotPolicyDisplay';
import { readAutopilotProfiles, writeAutopilotProfile } from './chatModeMemory';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export interface AutopilotToggleProps {
    policy: AutopilotPolicy;
    profiles?: Partial<AutopilotLevelProfiles>;
    /** The orchestrator works: a change applies from its next message, which the tooltip and popover note. */
    appliesLater?: boolean;
    /** The mode cannot change now (the chat is being made): the toggle stays as it is. */
    isDisabled?: boolean;
    gitContext?: AutopilotGitContext;
    projectId?: ProjectId;
    place?: Place;
    isWorktree?: boolean;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
    onProfilesChange?: (next: Partial<AutopilotLevelProfiles>) => Promise<boolean> | void;
    onChange: (policy: AutopilotPolicy) => void;
}

function formatPillLabel(policy: AutopilotPolicy): string {
    if (policy.level === 'full') {
        return m.desktop_autopilot_full();
    }
    if (policy.level === 'safe') {
        return m.desktop_autopilot_safe();
    }

    const parts = [
        policy.grill ? m.desktop_autopilot_grill() : undefined,
        policy.review.code || policy.review.visual ? m.desktop_autopilot_review_section() : undefined,
        policy.delivery.mode === 'merge-checkout' ? m.desktop_autopilot_tag_merge() : undefined,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : m.desktop_autopilot_manual();
}

function formatTooltipSummary(policy: AutopilotPolicy): string {
    return `${autopilotLevelLabel(policy.level)}: ${formatAutopilotPolicySummary(policy)}`;
}

/**
 * Single pill button under the composer showing `Safe` / `Full` (or `Manual` / active `Manual` switches like `Grill`, `Review`, `Merge`) and opening the Autopilot popover.
 * Cmd+Click (or Ctrl+Click) quickly toggles Manual <-> the chat's last active Autopilot preset without opening the popover.
 */
export function AutopilotToggle({
    policy,
    profiles,
    appliesLater,
    isDisabled,
    gitContext,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
    onProfilesChange,
    onChange,
}: AutopilotToggleProps) {
    const [isOpen, setIsOpen] = useState(false);
    const quickToggleRef = useRef(false);
    const name = m.desktop_conversation_autopilot();
    const statusLabel = formatPillLabel(policy);

    return (
        <PopoverTrigger
            isOpen={isOpen}
            onOpenChange={nextOpen => {
                if (quickToggleRef.current) {
                    quickToggleRef.current = false;
                    setIsOpen(false);
                    const nextProfiles: Partial<AutopilotLevelProfiles> = {
                        ...(profiles ?? readAutopilotProfiles()),
                    };
                    if (!nextProfiles[policy.level]) {
                        const snapshot = preferencesFromAutopilotPolicy(policy);
                        nextProfiles[policy.level] = snapshot;
                        if (onProfilesChange) void onProfilesChange(nextProfiles);
                        else writeAutopilotProfile(policy.level, snapshot);
                    }
                    onChange(toggleAutopilotPolicy(policy, nextProfiles));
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
                        <div>{formatTooltipSummary(policy)}</div>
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
            <Popover placement="top end" spacing="xl" className={styles.popover}>
                <AutopilotPopover
                    policy={policy}
                    profiles={profiles}
                    appliesLater={appliesLater}
                    onChange={onChange}
                    onProfilesChange={onProfilesChange}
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
