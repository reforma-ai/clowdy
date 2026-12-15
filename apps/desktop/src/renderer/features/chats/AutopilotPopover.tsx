import { Button } from '@clowdy/components/Button';
import { ListBoxItem, Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { OverlayTriggerStateContext, Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { Separator } from '@clowdy/components/Separator';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { CheckXsmall } from '@clowdy/icons/12';
import { Sliders } from '@clowdy/icons/14';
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
import { readCustomAutopilotPreset } from './chatModeMemory';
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
    customPreset?: AutopilotPolicy;
    appliesLater?: boolean;
    onChange: (next: AutopilotPolicy) => void;
    gitContext?: AutopilotGitContext;
    projectId?: ProjectId;
    place?: Place;
    isWorktree?: boolean;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}

const LEVELS: readonly AutopilotLevel[] = ['off', 'safe', 'full', 'custom'];
const TRIAGE_KEYS = ['conflicts', 'ci', 'bots', 'humans', 'autoReply'] as const;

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
    if (level === 'custom') return m.desktop_autopilot_custom();
    if (level === 'safe') return m.desktop_autopilot_safe();
    return m.desktop_conversation_off();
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

function CheckBoxIcon({ checked }: { checked: boolean }) {
    return (
        <span className={styles.checkBox} data-checked={checked || undefined} aria-hidden="true">
            {checked && <CheckXsmall />}
        </span>
    );
}

function AutopilotPopoverBody({
    policy,
    customPreset,
    onChange,
    gitContext,
    onConfigureRole,
}: {
    policy: AutopilotPolicy;
    customPreset?: AutopilotPolicy;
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
    const fullTriageSummary =
        triageTags(triage).length > 0 ? triageTags(triage).join(', ') : m.desktop_conversation_off();
    const triageSummary = triageLabel(triage);

    const deliveryItems = [
        { id: 'keep', label: m.desktop_autopilot_keep_here() },
        ...(showMergeCheckout
            ? [
                  {
                      id: 'merge-checkout',
                      label: m.desktop_autopilot_merge_into({ branch: gitContext.targetBranch || 'main' }),
                  },
              ]
            : []),
        ...(showRemoteOptions
            ? [
                  { id: 'pr', label: m.desktop_autopilot_open_pr({ branch: gitContext.baseBranch || 'main' }) },
                  { id: 'pr-merge', label: m.desktop_autopilot_open_and_auto_merge_pr() },
              ]
            : []),
    ];
    const selectedDeliveryKey =
        visibleDeliveryMode === 'pr' ? (triage.mergeWhenReady ? 'pr-merge' : 'pr') : visibleDeliveryMode;

    const configure = (roleId: 'review' | 'design') => {
        outerOverlay?.close();
        onConfigureRole?.(roleId);
    };

    const setLevel = (level: AutopilotLevel) => {
        onChange(applyAutopilotPreset(policy, level, customPreset ?? readCustomAutopilotPreset()));
    };

    const toggleGrill = (checked: boolean) => {
        const next = { ...policy, grill: checked };
        onChange(policy.level === 'off' ? next : enforceAutopilotLevel(next));
    };

    const updateReview = (key: 'code' | 'visual', checked: boolean) => {
        const next = {
            ...policy,
            review: { ...policy.review, [key]: checked },
        };
        onChange(policy.level === 'off' ? next : enforceAutopilotLevel(next));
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
                    <div className={styles.formGrid} data-inactive={isOff || undefined}>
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
                                    {item => <ListBoxItem id={item.id} text={item.label} />}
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
                                                    selectedKeys={selectedTriageKeys}
                                                    onSelectionChange={updateTriageSelection}
                                                >
                                                    <MenuItem
                                                        id="conflicts"
                                                        shouldCloseOnSelect={false}
                                                        startAffix={<CheckBoxIcon checked={triage.conflicts} />}
                                                        text={m.desktop_autopilot_triage_conflicts_action()}
                                                    />
                                                    <MenuItem
                                                        id="ci"
                                                        shouldCloseOnSelect={false}
                                                        startAffix={<CheckBoxIcon checked={triage.ci} />}
                                                        text={m.desktop_autopilot_triage_ci_action()}
                                                    />
                                                    <MenuItem
                                                        id="bots"
                                                        shouldCloseOnSelect={false}
                                                        startAffix={<CheckBoxIcon checked={triage.bots} />}
                                                        text={m.desktop_autopilot_triage_bots_action()}
                                                    />
                                                    <MenuItem
                                                        id="humans"
                                                        shouldCloseOnSelect={false}
                                                        startAffix={<CheckBoxIcon checked={triage.humans} />}
                                                        text={m.desktop_autopilot_triage_humans_action()}
                                                    />
                                                    <MenuSeparator />
                                                    <MenuItem
                                                        id="autoReply"
                                                        shouldCloseOnSelect={false}
                                                        startAffix={<CheckBoxIcon checked={triage.autoReply} />}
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
    customPreset,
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
            customPreset={customPreset}
            onChange={onChange}
            gitContext={resolved}
            onConfigureRole={onConfigureRole}
        />
    );
});

export function AutopilotPopover({
    policy,
    customPreset,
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
                customPreset={customPreset}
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
            customPreset={customPreset}
            onChange={onChange}
            gitContext={gitContext ?? DEFAULT_GIT_CONTEXT}
            onConfigureRole={onConfigureRole}
        />
    );
}
