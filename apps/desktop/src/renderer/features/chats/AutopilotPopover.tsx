import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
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
    enforceAutopilotLevel,
    resolveAutopilotTriage,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { use } from 'react';
import { Dialog, PopoverContext, type Selection } from 'react-aria-components';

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
        grill: false,
    };
}

function levelLabel(level: string): string {
    if (level === 'full') return m.desktop_autopilot_full();
    if (level === 'safe') return m.desktop_autopilot_safe();
    return m.desktop_conversation_off();
}

function deliverLabel(mode: AutopilotDeliveryMode, mergeWhenReady: boolean, targetBranch: string | undefined): string {
    if (mode === 'merge-checkout') {
        return m.desktop_autopilot_merge_into({ branch: targetBranch || 'main' });
    }
    if (mode === 'pr') {
        return mergeWhenReady ? m.desktop_autopilot_open_and_auto_merge_pr() : m.desktop_autopilot_open_pr();
    }
    return m.desktop_autopilot_keep_here();
}

const TRIAGE_KEYS = ['conflicts', 'ci', 'bots', 'humans', 'autoReply'] as const;

function triageTags(triage: ReturnType<typeof resolveAutopilotTriage>): string[] {
    if (!triage.enabled) return [];
    const tags: string[] = [];
    if (triage.conflicts) tags.push(m.desktop_autopilot_triage_conflicts());
    if (triage.ci) tags.push(m.desktop_autopilot_triage_ci());
    if (triage.bots) tags.push(m.desktop_autopilot_triage_bots_short());
    if (triage.humans) tags.push(m.desktop_autopilot_triage_humans_short());
    if (triage.autoReply) tags.push(m.desktop_autopilot_auto_reply());
    return tags;
}

function CheckBoxIcon({ checked }: { checked: boolean }) {
    return (
        <span className={styles.checkBox} data-checked={checked || undefined} aria-hidden="true">
            {checked && <Check size={10} />}
        </span>
    );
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

    const isOff = policy.level === 'off';
    const grillSelected = policy.grill ?? isOff;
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
    const triage = resolveAutopilotTriage(policy.delivery.triage);
    const activeTriageTags = triageTags(triage);
    const triageSummary = activeTriageTags.length > 0 ? activeTriageTags.join(', ') : m.desktop_conversation_off();

    const configure = (roleId: 'review' | 'design') => {
        outerOverlay?.close();
        onConfigureRole?.(roleId);
    };

    const setLevel = (level: AutopilotLevel) => {
        onChange(applyAutopilotPreset(policy, level));
    };

    const toggleGrill = (checked: boolean) => {
        onChange({ ...policy, grill: checked });
    };

    const updateReview = (key: 'code' | 'visual', checked: boolean) => {
        const base = activeBase(policy);
        onChange(
            enforceAutopilotLevel({
                ...base,
                review: { ...base.review, [key]: checked },
            })
        );
    };

    const selectDelivery = (mode: AutopilotDeliveryMode, mergeWhenReady?: boolean) => {
        const base = activeBase(policy);
        const currentTriage = resolveAutopilotTriage(base.delivery.triage);
        onChange(
            enforceAutopilotLevel({
                ...base,
                delivery: {
                    ...base.delivery,
                    mode,
                    triage: {
                        ...currentTriage,
                        ...(mergeWhenReady !== undefined && { mergeWhenReady }),
                    },
                },
            })
        );
    };

    const selectedTriageKeys = new Set(TRIAGE_KEYS.filter(key => triage[key]));

    const updateTriageSelection = (keys: Selection) => {
        const selected = keys === 'all' ? new Set<string>(TRIAGE_KEYS) : new Set([...keys].map(String));
        const base = activeBase(policy);
        const current = resolveAutopilotTriage(base.delivery.triage);
        const next: AutopilotTriagePolicy = {
            ...current,
            conflicts: selected.has('conflicts'),
            ci: selected.has('ci'),
            bots: selected.has('bots'),
            humans: selected.has('humans'),
            autoReply: selected.has('autoReply'),
        };
        onChange(
            enforceAutopilotLevel({
                ...base,
                delivery: {
                    ...base.delivery,
                    mode: 'pr',
                    triage: resolveAutopilotTriage(next),
                },
            })
        );
    };

    const currentDeliverLabel = deliverLabel(visibleDeliveryMode, triage.mergeWhenReady, gitContext.targetBranch);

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

            <div className={styles.section}>
                <div className={styles.toggleRow}>
                    <div className={styles.toggleLabelGroup}>
                        <Text variant="sm">{m.desktop_autopilot_grill()}</Text>
                    </div>
                    <Checkbox
                        size="sm"
                        className={styles.neutralCheck}
                        aria-label={m.desktop_autopilot_grill()}
                        isSelected={grillSelected}
                        onChange={toggleGrill}
                    />
                </div>

                <div className={styles.toggleRow} data-inactive={isOff || undefined}>
                    <div className={styles.toggleLabelGroup}>
                        <Text variant="sm">{m.desktop_autopilot_code_review()}</Text>
                        {onConfigureRole && (
                            <Button
                                size="xs"
                                variant="transparent"
                                className={styles.configureBtn}
                                aria-label={`${m.desktop_autopilot_configure_role()}: ${m.desktop_autopilot_code_review()}`}
                                onPress={() => configure('review')}
                            >
                                {m.desktop_autopilot_configure_role()}
                            </Button>
                        )}
                    </div>
                    <Checkbox
                        size="sm"
                        className={styles.neutralCheck}
                        aria-label={m.desktop_autopilot_code_review()}
                        isSelected={policy.review.code}
                        onChange={checked => updateReview('code', checked)}
                    />
                </div>

                <div className={styles.toggleRow} data-inactive={isOff || undefined}>
                    <div className={styles.toggleLabelGroup}>
                        <Text variant="sm">{m.desktop_autopilot_visual_review()}</Text>
                        {onConfigureRole && (
                            <Button
                                size="xs"
                                variant="transparent"
                                className={styles.configureBtn}
                                aria-label={`${m.desktop_autopilot_configure_role()}: ${m.desktop_autopilot_visual_review()}`}
                                onPress={() => configure('design')}
                            >
                                {m.desktop_autopilot_configure_role()}
                            </Button>
                        )}
                    </div>
                    <Checkbox
                        size="sm"
                        className={styles.neutralCheck}
                        aria-label={m.desktop_autopilot_visual_review()}
                        isSelected={policy.review.visual}
                        onChange={checked => updateReview('visual', checked)}
                    />
                </div>
            </div>

            {showDelivery && (
                <div className={styles.section} data-inactive={isOff || undefined}>
                    <PopoverContext.Provider value={null}>
                        <OverlayTriggerStateContext.Provider value={null}>
                            <div className={styles.fieldRow}>
                                <Text variant="sm" color="secondary" className={styles.fieldLabel}>
                                    {m.desktop_autopilot_delivery_section()}
                                </Text>
                                <MenuTrigger>
                                    <Button
                                        size="xs"
                                        variant="filling"
                                        color="secondary"
                                        className={styles.selectTrigger}
                                        contentClassName={styles.selectTriggerContent}
                                        aria-label={m.desktop_autopilot_delivery_section()}
                                    >
                                        <span className={styles.selectText}>{currentDeliverLabel}</span>
                                        <ChevronDown size={10} aria-hidden="true" className={styles.selectChevron} />
                                    </Button>
                                    <Popover
                                        placement="bottom end"
                                        offset={4}
                                        spacing="none"
                                        width={220}
                                        data-autopilot-submenu=""
                                    >
                                        <Menu size="sm" aria-label={m.desktop_autopilot_delivery_section()}>
                                            <MenuItem
                                                id="keep"
                                                onAction={() => selectDelivery('keep')}
                                                text={m.desktop_autopilot_keep_here()}
                                                endAffix={visibleDeliveryMode === 'keep' ? <Check /> : undefined}
                                            />
                                            {showMergeCheckout && (
                                                <MenuItem
                                                    id="merge-checkout"
                                                    onAction={() => selectDelivery('merge-checkout')}
                                                    text={m.desktop_autopilot_merge_into({
                                                        branch: gitContext.targetBranch || 'main',
                                                    })}
                                                    endAffix={
                                                        visibleDeliveryMode === 'merge-checkout' ? <Check /> : undefined
                                                    }
                                                />
                                            )}
                                            {showRemoteOptions && (
                                                <MenuItem
                                                    id="pr"
                                                    onAction={() => selectDelivery('pr', false)}
                                                    text={m.desktop_autopilot_open_pr()}
                                                    endAffix={
                                                        visibleDeliveryMode === 'pr' && !triage.mergeWhenReady ? (
                                                            <Check />
                                                        ) : undefined
                                                    }
                                                />
                                            )}
                                            {showRemoteOptions && (
                                                <MenuItem
                                                    id="pr-merge"
                                                    onAction={() => selectDelivery('pr', true)}
                                                    text={m.desktop_autopilot_open_and_auto_merge_pr()}
                                                    endAffix={
                                                        visibleDeliveryMode === 'pr' && triage.mergeWhenReady ? (
                                                            <Check />
                                                        ) : undefined
                                                    }
                                                />
                                            )}
                                        </Menu>
                                    </Popover>
                                </MenuTrigger>
                            </div>

                            {showTriage && (
                                <div className={styles.fieldRow}>
                                    <Text variant="sm" color="secondary" className={styles.fieldLabel}>
                                        {m.desktop_autopilot_triage_pr()}
                                    </Text>
                                    <MenuTrigger>
                                        <Button
                                            size="xs"
                                            variant="filling"
                                            color="secondary"
                                            className={styles.selectTrigger}
                                            contentClassName={styles.selectTriggerContent}
                                            aria-label={m.desktop_autopilot_triage_pr()}
                                        >
                                            <span className={styles.selectText} title={triageSummary}>
                                                {triageSummary}
                                            </span>
                                            <ChevronDown
                                                size={10}
                                                aria-hidden="true"
                                                className={styles.selectChevron}
                                            />
                                        </Button>
                                        <Popover
                                            placement="bottom end"
                                            offset={4}
                                            spacing="none"
                                            width={200}
                                            data-autopilot-submenu=""
                                        >
                                            <Menu
                                                size="sm"
                                                aria-label={m.desktop_autopilot_triage_pr()}
                                                selectionMode="multiple"
                                                selectedKeys={selectedTriageKeys}
                                                onSelectionChange={updateTriageSelection}
                                            >
                                                <MenuItem
                                                    id="conflicts"
                                                    shouldCloseOnSelect={false}
                                                    startAffix={<CheckBoxIcon checked={triage.conflicts} />}
                                                    text={m.desktop_autopilot_triage_conflicts()}
                                                />
                                                <MenuItem
                                                    id="ci"
                                                    shouldCloseOnSelect={false}
                                                    startAffix={<CheckBoxIcon checked={triage.ci} />}
                                                    text={m.desktop_autopilot_triage_ci()}
                                                />
                                                <MenuItem
                                                    id="bots"
                                                    shouldCloseOnSelect={false}
                                                    startAffix={<CheckBoxIcon checked={triage.bots} />}
                                                    text={m.desktop_autopilot_triage_bots_short()}
                                                />
                                                <MenuItem
                                                    id="humans"
                                                    shouldCloseOnSelect={false}
                                                    startAffix={<CheckBoxIcon checked={triage.humans} />}
                                                    text={m.desktop_autopilot_triage_humans_short()}
                                                />
                                                <MenuSeparator />
                                                <MenuItem
                                                    id="autoReply"
                                                    shouldCloseOnSelect={false}
                                                    startAffix={<CheckBoxIcon checked={triage.autoReply} />}
                                                    text={m.desktop_autopilot_auto_reply()}
                                                />
                                            </Menu>
                                        </Popover>
                                    </MenuTrigger>
                                </div>
                            )}
                        </OverlayTriggerStateContext.Provider>
                    </PopoverContext.Provider>
                </div>
            )}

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
