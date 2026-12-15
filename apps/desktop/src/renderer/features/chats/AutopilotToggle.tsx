import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Autopilot, ChevronDown } from '@clowdy/icons/14';
import { type AutopilotPolicy, toggleAutopilotPolicy } from '@clowdy/protocol';
import { useRef, useState } from 'react';

import { type AutopilotGitContext, AutopilotPopover } from './AutopilotPopover';
import styles from './AutopilotToggle.module.css';
import { readAutopilotPreferences } from './chatModeMemory';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export interface AutopilotToggleProps {
    policy: AutopilotPolicy;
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

function formatPillLabel(policy: AutopilotPolicy): string {
    const grillOn = Boolean(policy.grill);
    const hasReview = policy.review.code || policy.review.visual;
    const deliveryTag =
        policy.delivery.mode === 'pr'
            ? m.desktop_autopilot_tag_pr()
            : policy.delivery.mode === 'merge-checkout'
              ? m.desktop_autopilot_tag_merge()
              : undefined;

    if (policy.level === 'off') {
        const parts = [
            grillOn ? m.desktop_autopilot_grill() : undefined,
            hasReview ? m.desktop_autopilot_review_section() : undefined,
            deliveryTag,
        ].filter(Boolean);
        return parts.length > 0 ? parts.join(', ') : m.desktop_conversation_off();
    }

    const base = policy.level === 'full' ? m.desktop_autopilot_full() : m.desktop_autopilot_safe();
    const extras = [
        grillOn ? m.desktop_autopilot_grill() : undefined,
        policy.level === 'safe' && hasReview ? m.desktop_autopilot_review_section() : undefined,
        policy.level === 'safe' ? deliveryTag : undefined,
    ].filter(Boolean);
    return extras.length > 0 ? `${base}, ${extras.join(', ')}` : base;
}

function formatTooltipSummary(policy: AutopilotPolicy): string {
    const modeLabel =
        policy.level === 'full'
            ? m.desktop_autopilot_full()
            : policy.level === 'safe'
              ? m.desktop_autopilot_safe()
              : m.desktop_conversation_off();
    const fallbackHint =
        policy.level === 'full'
            ? m.desktop_autopilot_hint_full()
            : policy.level === 'safe'
              ? m.desktop_autopilot_hint_safe()
              : m.desktop_autopilot_hint_off();
    const active = [
        policy.grill ? m.desktop_autopilot_grill() : undefined,
        policy.review.code ? m.desktop_autopilot_code_review() : undefined,
        policy.review.visual ? m.desktop_autopilot_visual_review() : undefined,
        policy.delivery.mode === 'merge-checkout'
            ? m.desktop_autopilot_tag_merge()
            : policy.delivery.mode === 'pr'
              ? policy.delivery.triage.mergeWhenReady
                  ? m.desktop_autopilot_open_and_auto_merge_pr()
                  : m.desktop_autopilot_tag_pr()
              : undefined,
    ].filter(Boolean);
    return active.length > 0 ? `${modeLabel}: ${active.join(', ')}` : `${modeLabel}: ${fallbackHint}`;
}

/**
 * Single pill button under the composer summarizing active Autopilot features (`Off` / `Grill` / `Safe` / `Full` + active switches) and opening the Autopilot configuration popover.
 * Cmd+Click (or Ctrl+Click) quickly toggles Off <-> the chat's last active Autopilot preset without opening the popover.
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
                    onChange(toggleAutopilotPolicy(policy, readAutopilotPreferences()));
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
                    appliesLater={appliesLater}
                    onChange={onChange}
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
