import { Button } from '@clowdy/components/Button';
import { ListBoxItem, Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { OverlayTriggerStateContext, Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { Separator } from '@clowdy/components/Separator';
import { Switch, SwitchIndicator } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { Sliders } from '@clowdy/icons/14';
import {
    type AutopilotDeliveryMode,
    type AutopilotLevel,
    type AutopilotPolicy,
    type AutopilotTriagePolicy,
    applyAutopilotLevel,
    clampAutopilotPolicyForLevel,
    preferencesFromAutopilotPolicy,
    promoteAutopilotPolicyLevel,
    resolveAutopilotTriage,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { use, useState } from 'react';
import { Dialog, PopoverContext, type Selection } from 'react-aria-components';

import { useGitFacts } from '../changes/useGitFacts';
import styles from './AutopilotPopover.module.css';
import { readAutopilotProfiles, writeAutopilotProfile } from './chatModeMemory';
import { ReasoningSlider } from './ReasoningSlider';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export interface AutopilotGitContext {
    isRepository: boolean;
    hasRemote: boolean;
    isWorktree: boolean;
    targetBranch?: string;
    baseBranch?: string;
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
const TRIAGE_KEYS = ['conflicts', 'ci', 'bots', 'humans', 'autoReply'] as const;

const DEFAULT_GIT_CONTEXT: AutopilotGitContext = {
    isRepository: true,
    hasRemote: true,
    isWorktree: false,
};

function levelLabel(level: string): string {
    if (level === 'full') return m.desktop_autopilot_full();
    if (level === 'safe') return m.desktop_autopilot_safe();
    return m.desktop_conversation_off();
}

function levelDescription(level: string): string {
    if (level === 'full') return m.desktop_autopilot_hint_full();
    if (level === 'safe') return m.desktop_autopilot_hint_safe();
    return m.desktop_autopilot_hint_off();
}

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

function triageLabel(triage: ReturnType<typeof resolveAutopilotTriage>): string {
    if (!triage.enabled) return m.desktop_conversation_off();
    if (triage.conflicts && triage.ci && triage.bots && triage.humans) {
        return triage.autoReply ? m.desktop_autopilot_triage_all_auto_reply() : m.desktop_autopilot_triage_all();
    }
    return triageTags(triage).join(', ');
}

function AutopilotPopoverBody({
    policy,
    onChange,
    gitContext,
    onConfigureRole,
}: {
    policy: AutopilotPolicy;
    onChange: (next: AutopilotPolicy) => void;
    gitContext: AutopilotGitContext;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}) {
    const outerOverlay = use(OverlayTriggerStateContext);
    const [previewLevel, setPreviewLevel] = useState<AutopilotLevel | undefined>();
    const [sliderHoverOpen, setSliderHoverOpen] = useState(false);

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
    const fullTriageSummary =
        triageTags(triage).length > 0 ? triageTags(triage).join(', ') : m.desktop_conversation_off();
    const triageSummary = triageLabel(triage);

    const deliveryItems = [
        {
            id: 'keep',
            label: m.desktop_autopilot_keep_here(),
            description: m.desktop_autopilot_keep_here_description(),
        },
        ...(showMergeCheckout
            ? [
                  {
                      id: 'merge-checkout',
                      label: m.desktop_autopilot_merge_into({ branch: gitContext.targetBranch || 'main' }),
                      description: m.desktop_autopilot_merge_into_description({
                          branch: gitContext.targetBranch || 'main',
                      }),
                  },
              ]
            : []),
        ...(showRemoteOptions
            ? [
                  {
                      id: 'pr',
                      label: m.desktop_autopilot_open_pr({ branch: gitContext.baseBranch || 'main' }),
                      description: isOff
                          ? m.desktop_autopilot_open_pr_safe_description()
                          : m.desktop_autopilot_open_pr_description(),
                  },
                  {
                      id: 'pr-merge',
                      label: m.desktop_autopilot_open_and_auto_merge_pr(),
                      description:
                          policy.level !== 'full'
                              ? m.desktop_autopilot_open_and_auto_merge_pr_full_description()
                              : m.desktop_autopilot_open_and_auto_merge_pr_description(),
                  },
              ]
            : []),
    ];
    const selectedDeliveryKey =
        visibleDeliveryMode === 'pr' ? (triage.mergeWhenReady ? 'pr-merge' : 'pr') : visibleDeliveryMode;

    const configure = (roleId: 'review' | 'design') => {
        outerOverlay?.close();
        onConfigureRole?.(roleId);
    };

    const saveCurrentLevelAndApply = (nextRaw: AutopilotPolicy) => {
        const clamped = clampAutopilotPolicyForLevel(nextRaw);
        writeAutopilotProfile(clamped.level, preferencesFromAutopilotPolicy(clamped));
        onChange(clamped);
    };

    const loadTargetBase = (targetLevel: AutopilotLevel): AutopilotPolicy => {
        if (targetLevel === policy.level) {
            return policy;
        }
        const profiles = readAutopilotProfiles();
        if (!profiles[policy.level]) {
            const current = preferencesFromAutopilotPolicy(policy);
            writeAutopilotProfile(policy.level, current);
            profiles[policy.level] = current;
        }
        return applyAutopilotLevel(policy, targetLevel, profiles);
    };

    const setLevel = (level: AutopilotLevel) => {
        onChange(loadTargetBase(level));
    };

    const toggleGrill = (checked: boolean) => {
        saveCurrentLevelAndApply({ ...policy, grill: checked });
    };

    const updateReview = (key: 'code' | 'visual', checked: boolean) => {
        const review = { ...policy.review, [key]: checked };
        saveCurrentLevelAndApply({ ...policy, review });
    };

    const selectDelivery = (mode: AutopilotDeliveryMode, mergeWhenReady?: boolean) => {
        const targetLevel = promoteAutopilotPolicyLevel({
            ...policy,
            delivery: {
                mode,
                triage: {
                    ...resolveAutopilotTriage(policy.delivery.triage),
                    mergeWhenReady: mode === 'pr' ? Boolean(mergeWhenReady) : false,
                },
            },
        }).level;
        const targetBase = loadTargetBase(targetLevel);
        const baseTriage = resolveAutopilotTriage(targetBase.delivery.triage);
        const nextDelivery = {
            mode,
            triage: resolveAutopilotTriage({
                ...baseTriage,
                mergeWhenReady: mode === 'pr' ? Boolean(mergeWhenReady) : false,
            }),
        };
        saveCurrentLevelAndApply({ ...targetBase, delivery: nextDelivery });
    };

    const selectedTriageKeys = new Set(TRIAGE_KEYS.filter(key => triage[key]));

    const updateTriageSelection = (keys: Selection) => {
        const selected = keys === 'all' ? new Set<string>(TRIAGE_KEYS) : new Set([...keys].map(String));
        const targetLevel = promoteAutopilotPolicyLevel({
            ...policy,
            delivery: {
                mode: 'pr',
                triage: {
                    ...resolveAutopilotTriage(policy.delivery.triage),
                    autoReply: selected.has('autoReply'),
                },
            },
        }).level;
        const targetBase = loadTargetBase(targetLevel);
        const baseTriage = resolveAutopilotTriage(targetBase.delivery.triage);
        const nextTriage: AutopilotTriagePolicy = {
            ...baseTriage,
            conflicts: selected.has('conflicts'),
            ci: selected.has('ci'),
            bots: selected.has('bots'),
            humans: selected.has('humans'),
            autoReply: selected.has('autoReply'),
        };
        saveCurrentLevelAndApply({
            ...targetBase,
            delivery: {
                ...targetBase.delivery,
                mode: 'pr',
                triage: resolveAutopilotTriage(nextTriage),
            },
        });
    };

    return (
        <Dialog aria-label={m.desktop_conversation_autopilot()} className={styles.root}>
            <div className={styles.section}>
                <div className={styles.toggleRow}>
                    <div className={styles.rowHeading}>
                        <Text variant="md" weight="medium">
                            {m.desktop_autopilot_grill()}
                        </Text>
                        <Text variant="xs" color="secondary">
                            {m.desktop_autopilot_grill_description()}
                        </Text>
                    </div>
                    <Switch
                        size="sm"
                        aria-label={m.desktop_autopilot_grill()}
                        isSelected={grillSelected}
                        onChange={toggleGrill}
                    />
                </div>

                <div className={styles.toggleRow}>
                    <div className={styles.rowHeading}>
                        <div className={styles.toggleLabelGroup}>
                            <Text variant="md" weight="medium">
                                {m.desktop_autopilot_code_review()}
                            </Text>
                            {onConfigureRole && (
                                <Button
                                    size="xs"
                                    iconOnly
                                    variant="filling"
                                    color="secondary"
                                    className={styles.configureBtn}
                                    aria-label={`${m.desktop_autopilot_configure_role()}: ${m.desktop_autopilot_code_review()}`}
                                    tooltip={m.desktop_autopilot_configure_role()}
                                    onPress={() => configure('review')}
                                >
                                    <Sliders />
                                </Button>
                            )}
                        </div>
                        <Text variant="xs" color="secondary">
                            {m.desktop_autopilot_code_review_description()}
                        </Text>
                    </div>
                    <Switch
                        size="sm"
                        aria-label={m.desktop_autopilot_code_review()}
                        isSelected={policy.review.code}
                        onChange={checked => updateReview('code', checked)}
                    />
                </div>

                <div className={styles.toggleRow}>
                    <div className={styles.rowHeading}>
                        <div className={styles.toggleLabelGroup}>
                            <Text variant="md" weight="medium">
                                {m.desktop_autopilot_visual_review()}
                            </Text>
                            {onConfigureRole && (
                                <Button
                                    size="xs"
                                    iconOnly
                                    variant="filling"
                                    color="secondary"
                                    className={styles.configureBtn}
                                    aria-label={`${m.desktop_autopilot_configure_role()}: ${m.desktop_autopilot_visual_review()}`}
                                    tooltip={m.desktop_autopilot_configure_role()}
                                    onPress={() => configure('design')}
                                >
                                    <Sliders />
                                </Button>
                            )}
                        </div>
                        <Text variant="xs" color="secondary">
                            {m.desktop_autopilot_visual_review_description()}
                        </Text>
                    </div>
                    <Switch
                        size="sm"
                        aria-label={m.desktop_autopilot_visual_review()}
                        isSelected={policy.review.visual}
                        onChange={checked => updateReview('visual', checked)}
                    />
                </div>
            </div>

            {showDelivery && (
                <>
                    <Separator spacing={0} />
                    <div className={styles.formGrid}>
                        <PopoverContext.Provider value={null}>
                            <OverlayTriggerStateContext.Provider value={null}>
                                <div className={styles.rowHeading}>
                                    <Text variant="md" weight="medium" className={styles.fieldLabel}>
                                        {m.desktop_autopilot_delivery_section()}
                                    </Text>
                                    <Text variant="xs" color="secondary">
                                        {m.desktop_autopilot_delivery_description()}
                                    </Text>
                                </div>
                                <Select
                                    size="sm"
                                    variant="filled"
                                    aria-label={m.desktop_autopilot_delivery_section()}
                                    placement="bottom end"
                                    popoverClassName={styles.submenuPopover}
                                    valueDisplay="text"
                                    items={deliveryItems}
                                    selectedKey={selectedDeliveryKey}
                                    onSelectionChange={(key: unknown) => {
                                        if (key === 'keep') selectDelivery('keep');
                                        else if (key === 'merge-checkout') selectDelivery('merge-checkout');
                                        else if (key === 'pr') selectDelivery('pr', false);
                                        else if (key === 'pr-merge') selectDelivery('pr', true);
                                    }}
                                >
                                    {item => (
                                        <ListBoxItem
                                            id={item.id}
                                            text={item.label}
                                            description={item.description}
                                            stacked
                                        />
                                    )}
                                </Select>

                                {showTriage && (
                                    <>
                                        <div className={styles.rowHeading}>
                                            <Text variant="md" weight="medium" className={styles.fieldLabel}>
                                                {m.desktop_autopilot_triage_pr()}
                                            </Text>
                                            <Text variant="xs" color="secondary">
                                                {m.desktop_autopilot_triage_description()}
                                            </Text>
                                        </div>
                                        <MenuTrigger>
                                            <Button
                                                size="sm"
                                                variant="filled"
                                                color="secondary"
                                                fullWidth
                                                className={styles.triageTrigger}
                                                contentClassName={styles.triageTriggerContent}
                                                aria-label={m.desktop_autopilot_triage_pr()}
                                            >
                                                <span className={styles.selectText} title={fullTriageSummary}>
                                                    {triageSummary}
                                                </span>
                                                <ChevronDown aria-hidden="true" className={styles.selectChevron} />
                                            </Button>
                                            <Popover
                                                placement="bottom end"
                                                offset={4}
                                                spacing="xs"
                                                className={styles.submenuPopover}
                                                data-autopilot-submenu=""
                                            >
                                                <Menu
                                                    size="sm"
                                                    aria-label={m.desktop_autopilot_triage_pr()}
                                                    selectionMode="multiple"
                                                    selectionAppearance="control"
                                                    selectedKeys={selectedTriageKeys}
                                                    onSelectionChange={updateTriageSelection}
                                                >
                                                    <MenuItem
                                                        id="conflicts"
                                                        shouldCloseOnSelect={false}
                                                        endAffix={<SwitchIndicator isSelected={triage.conflicts} />}
                                                        text={m.desktop_autopilot_triage_conflicts_action()}
                                                    />
                                                    <MenuItem
                                                        id="ci"
                                                        shouldCloseOnSelect={false}
                                                        endAffix={<SwitchIndicator isSelected={triage.ci} />}
                                                        text={m.desktop_autopilot_triage_ci_action()}
                                                    />
                                                    <MenuItem
                                                        id="bots"
                                                        shouldCloseOnSelect={false}
                                                        endAffix={<SwitchIndicator isSelected={triage.bots} />}
                                                        text={m.desktop_autopilot_triage_bots_action()}
                                                    />
                                                    <MenuItem
                                                        id="humans"
                                                        shouldCloseOnSelect={false}
                                                        endAffix={<SwitchIndicator isSelected={triage.humans} />}
                                                        text={m.desktop_autopilot_triage_humans_action()}
                                                    />
                                                    <MenuSeparator />
                                                    <MenuItem
                                                        id="autoReply"
                                                        shouldCloseOnSelect={false}
                                                        description={
                                                            policy.level !== 'full'
                                                                ? m.desktop_autopilot_full()
                                                                : undefined
                                                        }
                                                        endAffix={<SwitchIndicator isSelected={triage.autoReply} />}
                                                        text={m.desktop_autopilot_triage_auto_reply_action()}
                                                    />
                                                </Menu>
                                            </Popover>
                                        </MenuTrigger>
                                    </>
                                )}
                            </OverlayTriggerStateContext.Provider>
                        </PopoverContext.Provider>
                    </div>
                </>
            )}

            <Separator spacing={0} />

            <div className={styles.sliderSection}>
                <Text variant="sm" color="secondary">
                    {m.desktop_conversation_autopilot()}
                </Text>
                <Tooltip
                    content={levelDescription(previewLevel ?? policy.level)}
                    placement="top"
                    wrapTrigger
                    isOpen={previewLevel !== undefined || sliderHoverOpen}
                    onOpenChange={setSliderHoverOpen}
                    delay={250}
                    warmUp
                >
                    <ReasoningSlider
                        levels={LEVELS}
                        value={policy.level}
                        onChange={level => setLevel(level as AutopilotLevel)}
                        onPreviewChange={level => setPreviewLevel(level as AutopilotLevel | undefined)}
                        aria-label={m.desktop_conversation_autopilot()}
                        formatValue={levelLabel}
                        inactive={(previewLevel ?? policy.level) === 'off'}
                    />
                </Tooltip>
                <div className={styles.stops}>
                    {LEVELS.map(level => (
                        <Tooltip key={level} content={levelDescription(level)} placement="top" delay={250} warmUp>
                            <button
                                key={level}
                                type="button"
                                className={styles.stopLabel}
                                data-stop={level}
                                data-selected={(previewLevel ?? policy.level) === level || undefined}
                                onClick={() => setLevel(level)}
                            >
                                {levelLabel(level)}
                            </button>
                        </Tooltip>
                    ))}
                </div>
            </div>
        </Dialog>
    );
}

const AutopilotPopoverWithGit = observer(function AutopilotPopoverWithGit({
    policy,
    onChange,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
}: Omit<AutopilotPopoverProps, 'gitContext' | 'appliesLater'> & { projectId: ProjectId; place: Place }) {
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

    const baseBranch = place.folder.settings?.baseBranch || 'main';
    const resolved: AutopilotGitContext = {
        isRepository: effectiveStatus ? effectiveStatus.isRepository : true,
        hasRemote: effectiveStatus?.isRepository === true ? effectiveStatus.origin : true,
        isWorktree: resolvedWorktree,
        ...(targetBranch && { targetBranch }),
        baseBranch,
    };

    return (
        <AutopilotPopoverBody
            policy={policy}
            onChange={onChange}
            gitContext={resolved}
            onConfigureRole={onConfigureRole}
        />
    );
});

export function AutopilotPopover({
    policy,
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
            onChange={onChange}
            gitContext={gitContext ?? DEFAULT_GIT_CONTEXT}
            onConfigureRole={onConfigureRole}
        />
    );
}
