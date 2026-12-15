import { Menu, MenuItem, MenuSeparator } from '@clowdy/components/List';
import { OverlayTriggerStateContext, Popover } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Check, ChevronDown } from '@clowdy/icons/14';
import {
    type AutopilotDeliveryMode,
    type AutopilotLevel,
    type AutopilotPolicy,
    type AutopilotTriagePolicy,
    applyAutopilotPreset,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { type ReactNode, use, useRef, useState } from 'react';
import { Dialog, PopoverContext } from 'react-aria-components';

import { useGitFacts } from '../changes/useGitFacts';
import styles from './AutopilotPopover.module.css';
import { ReasoningSlider } from './ReasoningSlider';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export interface AutopilotGitContext {
    isRepository: boolean;
    hasRemote: boolean;
    isWorktree: boolean;
    targetBranch?: string;
}

export interface AutopilotPopoverProps {
    policy: AutopilotPolicy;
    appliesLater?: boolean;
    onChange: (next: AutopilotPolicy) => void;
    gitContext?: AutopilotGitContext;
    projectId?: ProjectId;
    place?: Place;
    isWorktree?: boolean;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}

type SectionKey = 'review' | 'delivery' | 'triage';

const LEVELS: readonly AutopilotLevel[] = ['off', 'safe', 'full'];

const DEFAULT_GIT_CONTEXT: AutopilotGitContext = {
    isRepository: true,
    hasRemote: true,
    isWorktree: false,
};

function activeBase(policy: AutopilotPolicy): AutopilotPolicy {
    if (policy.level !== 'off') return policy;
    return {
        ...policy,
        level: policy.lastActiveLevel ?? 'safe',
    };
}

function levelLabel(level: string): string {
    if (level === 'full') return m.desktop_autopilot_full();
    if (level === 'safe') return m.desktop_autopilot_safe();
    return m.desktop_conversation_off();
}

function reviewSummary(review: AutopilotPolicy['review']): string {
    if (review.code && review.visual) return m.desktop_autopilot_review_both();
    if (review.code) return m.desktop_autopilot_review_code_only();
    if (review.visual) return m.desktop_autopilot_review_visual_only();
    return m.desktop_autopilot_review_none();
}

function deliverySummary(
    mode: AutopilotDeliveryMode,
    mergeWhenReady: boolean,
    targetBranch: string | undefined
): ReactNode {
    if (mode === 'merge-checkout') {
        return m.desktop_autopilot_merge_into({ branch: targetBranch || 'main' });
    }
    if (mode === 'pr') {
        if (!mergeWhenReady) return m.desktop_autopilot_open_pr();
        const token = '__AUTO_MERGE__';
        const [before = '', after = ''] = m.desktop_autopilot_delivery_auto_merge_label({ action: token }).split(token);
        return (
            <>
                {before}
                <span className={styles.accent}>{m.desktop_autopilot_auto_merge_word()}</span>
                {after}
            </>
        );
    }
    return m.desktop_autopilot_keep_here();
}

function triageSummary(triage: AutopilotTriagePolicy): string {
    if (!triage.enabled) return m.desktop_autopilot_triage_off();
    if (triage.comments === 'bots') {
        return triage.autoReply ? m.desktop_autopilot_triage_bots_reply() : m.desktop_autopilot_triage_bots();
    }
    return triage.autoReply ? m.desktop_autopilot_triage_all_reply() : m.desktop_autopilot_triage_all();
}

function AutopilotPopoverBody({
    policy,
    appliesLater,
    onChange,
    gitContext,
    onConfigureRole,
}: {
    policy: AutopilotPolicy;
    appliesLater?: boolean;
    onChange: (next: AutopilotPolicy) => void;
    gitContext: AutopilotGitContext;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}) {
    const outerOverlay = use(OverlayTriggerStateContext);
    const [openSection, setOpenSection] = useState<SectionKey | null>(null);
    const reviewRef = useRef<HTMLDivElement>(null);
    const deliveryRef = useRef<HTMLDivElement>(null);
    const triageRef = useRef<HTMLDivElement>(null);

    const isOff = policy.level === 'off';
    const showDelivery = gitContext.isRepository;
    const showRemoteOptions = gitContext.hasRemote;
    const showMergeCheckout = gitContext.isWorktree;
    const visibleDeliveryMode: AutopilotDeliveryMode =
        policy.delivery.mode === 'merge-checkout' && !showMergeCheckout
            ? 'keep'
            : policy.delivery.mode === 'pr' && !showRemoteOptions
              ? 'keep'
              : policy.delivery.mode;
    const showTriage = showDelivery && showRemoteOptions && visibleDeliveryMode === 'pr';

    const toggleSection = (section: SectionKey) => {
        setOpenSection(current => (current === section ? null : section));
    };

    const closeSection = (ref?: { current: HTMLDivElement | null }) => {
        setOpenSection(null);
        requestAnimationFrame(() => ref?.current?.focus());
    };

    const configure = (roleId: 'review' | 'design') => {
        setOpenSection(null);
        outerOverlay?.close();
        onConfigureRole?.(roleId);
    };

    const setLevel = (level: AutopilotLevel) => {
        setOpenSection(null);
        onChange(applyAutopilotPreset(policy, level));
    };

    const updateReview = (key: 'code' | 'visual', checked: boolean) => {
        const base = activeBase(policy);
        onChange({
            ...base,
            review: { ...base.review, [key]: checked },
        });
    };

    const selectDelivery = (mode: AutopilotDeliveryMode, mergeWhenReady?: boolean) => {
        const base = activeBase(policy);
        onChange({
            ...base,
            delivery: {
                ...base.delivery,
                mode,
                triage:
                    mergeWhenReady !== undefined ? { ...base.delivery.triage, mergeWhenReady } : base.delivery.triage,
            },
        });
        setOpenSection(null);
    };

    const updateTriage = (patch: Partial<AutopilotTriagePolicy>) => {
        const base = activeBase(policy);
        onChange({
            ...base,
            delivery: {
                ...base.delivery,
                mode: 'pr',
                triage: { ...base.delivery.triage, ...patch },
            },
        });
    };

    return (
        <Dialog aria-label={m.desktop_conversation_autopilot()} className={styles.root}>
            <div className={styles.header}>
                <Text variant="label" weight="semibold">
                    {m.desktop_conversation_autopilot()}
                </Text>
                {appliesLater && (
                    <Text variant="xs" color="secondary">
                        {m.desktop_conversation_a_change_applies_from_the_next_message()}
                    </Text>
                )}
            </div>

            <div className={styles.rows} data-inactive={isOff || undefined}>
                <PopoverContext.Provider value={null}>
                    <OverlayTriggerStateContext.Provider value={null}>
                        <Menu
                            size="sm"
                            aria-label={m.desktop_autopilot_configure_aria()}
                            className={styles.selectList}
                            onAction={key => {
                                if (key === 'review' || key === 'delivery' || key === 'triage') {
                                    toggleSection(key);
                                }
                            }}
                        >
                            <MenuItem
                                ref={reviewRef}
                                id="review"
                                shouldCloseOnSelect={false}
                                textValue={reviewSummary(policy.review)}
                                endAffix={<ChevronDown className={styles.rowChevron} />}
                            >
                                <span className={styles.rowSummary}>{reviewSummary(policy.review)}</span>
                            </MenuItem>
                            {showDelivery && (
                                <MenuItem
                                    ref={deliveryRef}
                                    id="delivery"
                                    shouldCloseOnSelect={false}
                                    textValue={
                                        visibleDeliveryMode === 'pr' && policy.delivery.triage.mergeWhenReady
                                            ? m.desktop_autopilot_open_and_auto_merge_pr()
                                            : visibleDeliveryMode === 'pr'
                                              ? m.desktop_autopilot_open_pr()
                                              : visibleDeliveryMode === 'merge-checkout'
                                                ? m.desktop_autopilot_merge_into({
                                                      branch: gitContext.targetBranch || 'main',
                                                  })
                                                : m.desktop_autopilot_keep_here()
                                    }
                                    endAffix={<ChevronDown className={styles.rowChevron} />}
                                >
                                    <span className={styles.rowSummary}>
                                        {deliverySummary(
                                            visibleDeliveryMode,
                                            policy.delivery.triage.mergeWhenReady,
                                            gitContext.targetBranch
                                        )}
                                    </span>
                                </MenuItem>
                            )}
                            {showTriage && (
                                <MenuItem
                                    ref={triageRef}
                                    id="triage"
                                    shouldCloseOnSelect={false}
                                    textValue={triageSummary(policy.delivery.triage)}
                                    endAffix={<ChevronDown className={styles.rowChevron} />}
                                >
                                    <span className={styles.rowSummary}>{triageSummary(policy.delivery.triage)}</span>
                                </MenuItem>
                            )}
                        </Menu>

                        <Popover
                            triggerRef={reviewRef}
                            isOpen={openSection === 'review'}
                            data-autopilot-submenu=""
                            shouldCloseOnInteractOutside={element => !reviewRef.current?.contains(element)}
                            onOpenChange={open => {
                                if (!open) closeSection(reviewRef);
                            }}
                            placement="bottom start"
                            offset={4}
                            spacing="none"
                            width={220}
                        >
                            <Menu size="sm" autoFocus="first" aria-label={m.desktop_autopilot_review_section()}>
                                <MenuItem
                                    id="code"
                                    shouldCloseOnSelect={false}
                                    onAction={() => updateReview('code', !policy.review.code)}
                                    text={m.desktop_autopilot_code_review()}
                                    endAffix={policy.review.code ? <Check /> : undefined}
                                />
                                <MenuItem
                                    id="visual"
                                    shouldCloseOnSelect={false}
                                    onAction={() => updateReview('visual', !policy.review.visual)}
                                    text={m.desktop_autopilot_visual_review()}
                                    endAffix={policy.review.visual ? <Check /> : undefined}
                                />
                                {onConfigureRole && (
                                    <>
                                        <MenuSeparator />
                                        <MenuItem
                                            id="configure-review"
                                            shouldCloseOnSelect={false}
                                            onAction={() => configure('review')}
                                            text={m.desktop_autopilot_configure_review_role()}
                                        />
                                        <MenuItem
                                            id="configure-design"
                                            shouldCloseOnSelect={false}
                                            onAction={() => configure('design')}
                                            text={m.desktop_autopilot_configure_design_role()}
                                        />
                                    </>
                                )}
                            </Menu>
                        </Popover>

                        {showDelivery && (
                            <Popover
                                triggerRef={deliveryRef}
                                isOpen={openSection === 'delivery'}
                                data-autopilot-submenu=""
                                shouldCloseOnInteractOutside={element => !deliveryRef.current?.contains(element)}
                                onOpenChange={open => {
                                    if (!open) closeSection(deliveryRef);
                                }}
                                placement="bottom start"
                                offset={4}
                                spacing="none"
                                width={236}
                            >
                                <Menu size="sm" autoFocus="first" aria-label={m.desktop_autopilot_delivery_section()}>
                                    <MenuItem
                                        id="keep"
                                        shouldCloseOnSelect={false}
                                        onAction={() => selectDelivery('keep')}
                                        text={m.desktop_autopilot_keep_here()}
                                        endAffix={visibleDeliveryMode === 'keep' ? <Check /> : undefined}
                                    />
                                    {showMergeCheckout && (
                                        <MenuItem
                                            id="merge-checkout"
                                            shouldCloseOnSelect={false}
                                            onAction={() => selectDelivery('merge-checkout')}
                                            text={m.desktop_autopilot_merge_into({
                                                branch: gitContext.targetBranch || 'main',
                                            })}
                                            endAffix={visibleDeliveryMode === 'merge-checkout' ? <Check /> : undefined}
                                        />
                                    )}
                                    {showRemoteOptions && (
                                        <MenuItem
                                            id="pr"
                                            shouldCloseOnSelect={false}
                                            onAction={() => selectDelivery('pr', false)}
                                            text={m.desktop_autopilot_open_pr()}
                                            endAffix={
                                                visibleDeliveryMode === 'pr' &&
                                                !policy.delivery.triage.mergeWhenReady ? (
                                                    <Check />
                                                ) : undefined
                                            }
                                        />
                                    )}
                                    {showRemoteOptions && (
                                        <MenuItem
                                            id="pr-merge"
                                            shouldCloseOnSelect={false}
                                            onAction={() => selectDelivery('pr', true)}
                                            text={m.desktop_autopilot_open_and_auto_merge_pr()}
                                            endAffix={
                                                visibleDeliveryMode === 'pr' &&
                                                policy.delivery.triage.mergeWhenReady ? (
                                                    <Check />
                                                ) : undefined
                                            }
                                        />
                                    )}
                                </Menu>
                            </Popover>
                        )}

                        {showTriage && (
                            <Popover
                                triggerRef={triageRef}
                                isOpen={openSection === 'triage'}
                                data-autopilot-submenu=""
                                shouldCloseOnInteractOutside={element => !triageRef.current?.contains(element)}
                                onOpenChange={open => {
                                    if (!open) closeSection(triageRef);
                                }}
                                placement="bottom start"
                                offset={4}
                                spacing="none"
                                width={220}
                            >
                                <Menu size="sm" autoFocus="first" aria-label={m.desktop_autopilot_triage_pr()}>
                                    <MenuItem
                                        id="off"
                                        shouldCloseOnSelect={false}
                                        onAction={() => {
                                            updateTriage({ enabled: false });
                                            setOpenSection(null);
                                        }}
                                        text={m.desktop_autopilot_triage_off()}
                                        endAffix={!policy.delivery.triage.enabled ? <Check /> : undefined}
                                    />
                                    <MenuSeparator />
                                    <MenuItem
                                        id="bots"
                                        shouldCloseOnSelect={false}
                                        onAction={() => updateTriage({ enabled: true, comments: 'bots' })}
                                        text={m.desktop_autopilot_triage_comments_bots()}
                                        endAffix={
                                            policy.delivery.triage.enabled &&
                                            policy.delivery.triage.comments === 'bots' ? (
                                                <Check />
                                            ) : undefined
                                        }
                                    />
                                    <MenuItem
                                        id="all"
                                        shouldCloseOnSelect={false}
                                        onAction={() => updateTriage({ enabled: true, comments: 'all' })}
                                        text={m.desktop_autopilot_triage_comments_all()}
                                        endAffix={
                                            policy.delivery.triage.enabled &&
                                            policy.delivery.triage.comments === 'all' ? (
                                                <Check />
                                            ) : undefined
                                        }
                                    />
                                    <MenuSeparator />
                                    <MenuItem
                                        id="auto-reply"
                                        shouldCloseOnSelect={false}
                                        onAction={() =>
                                            updateTriage({
                                                enabled: true,
                                                autoReply: !(
                                                    policy.delivery.triage.enabled && policy.delivery.triage.autoReply
                                                ),
                                            })
                                        }
                                        text={m.desktop_autopilot_auto_reply()}
                                        endAffix={
                                            policy.delivery.triage.enabled && policy.delivery.triage.autoReply ? (
                                                <Check />
                                            ) : undefined
                                        }
                                    />
                                </Menu>
                            </Popover>
                        )}
                    </OverlayTriggerStateContext.Provider>
                </PopoverContext.Provider>
            </div>

            <Separator className={styles.separator} />

            <div className={styles.sliderSection}>
                <ReasoningSlider
                    levels={LEVELS}
                    value={policy.level}
                    onChange={level => setLevel(level as AutopilotLevel)}
                    aria-label={m.desktop_conversation_autopilot()}
                    formatValue={levelLabel}
                    inactive={isOff}
                />
                <div className={styles.stops}>
                    {LEVELS.map(level => (
                        <button
                            key={level}
                            type="button"
                            className={styles.stopLabel}
                            data-selected={policy.level === level || undefined}
                            onClick={() => setLevel(level)}
                        >
                            {levelLabel(level)}
                        </button>
                    ))}
                </div>
            </div>
        </Dialog>
    );
}

const AutopilotPopoverWithGit = observer(function AutopilotPopoverWithGit({
    policy,
    appliesLater,
    onChange,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
}: Omit<AutopilotPopoverProps, 'gitContext'> & { projectId: ProjectId; place: Place }) {
    const resolvedWorktree = Boolean(isWorktree || place.workspace);
    const mainPlace: Place | undefined = place.workspace ? { folder: place.folder } : undefined;
    const facts = useGitFacts(projectId, place);
    const mainFacts = useGitFacts(projectId, mainPlace);

    const status = facts?.status.value;
    const mainStatus = place.workspace ? mainFacts?.status.value : status;
    const effectiveStatus = status ?? mainStatus;
    const targetBranch =
        mainStatus?.isRepository === true && (mainStatus.head.kind === 'branch' || mainStatus.head.kind === 'unborn')
            ? mainStatus.head.name
            : place.folder.settings?.baseBranch;

    const resolved: AutopilotGitContext = {
        isRepository: effectiveStatus ? effectiveStatus.isRepository : true,
        hasRemote: effectiveStatus?.isRepository === true ? effectiveStatus.origin : true,
        isWorktree: resolvedWorktree,
        ...(targetBranch && { targetBranch }),
    };

    return (
        <AutopilotPopoverBody
            policy={policy}
            appliesLater={appliesLater}
            onChange={onChange}
            gitContext={resolved}
            onConfigureRole={onConfigureRole}
        />
    );
});

export function AutopilotPopover({
    policy,
    appliesLater,
    onChange,
    gitContext,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
}: AutopilotPopoverProps) {
    if (!gitContext && projectId && place) {
        return (
            <AutopilotPopoverWithGit
                policy={policy}
                appliesLater={appliesLater}
                onChange={onChange}
                projectId={projectId}
                place={place}
                isWorktree={isWorktree}
                onConfigureRole={onConfigureRole}
            />
        );
    }

    return (
        <AutopilotPopoverBody
            policy={policy}
            appliesLater={appliesLater}
            onChange={onChange}
            gitContext={gitContext ?? DEFAULT_GIT_CONTEXT}
            onConfigureRole={onConfigureRole}
        />
    );
}
