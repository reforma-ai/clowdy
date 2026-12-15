import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { OverlayTriggerStateContext } from '@clowdy/components/Popover';
import { Radio, RadioGroup } from '@clowdy/components/Radio';
import { Separator } from '@clowdy/components/Separator';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { Autopilot as AutopilotIcon } from '@clowdy/icons/14';
import {
    type AutopilotDeliveryMode,
    type AutopilotLevel,
    type AutopilotPolicy,
    type AutopilotTriageComments,
    applyAutopilotPreset,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { use } from 'react';

import { useGitFacts } from '../changes/useGitFacts';
import styles from './AutopilotPopover.module.css';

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
    onChange: (next: AutopilotPolicy) => void;
    gitContext?: AutopilotGitContext;
    projectId?: ProjectId;
    place?: Place;
    isWorktree?: boolean;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}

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

function hintOf(level: AutopilotLevel): string {
    if (level === 'full') return m.desktop_autopilot_hint_full();
    if (level === 'safe') return m.desktop_autopilot_hint_safe();
    return m.desktop_autopilot_hint_off();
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
    const overlay = use(OverlayTriggerStateContext);
    const isOff = policy.level === 'off';
    const showDelivery = gitContext.isRepository;
    const showRemoteOptions = gitContext.hasRemote;
    const showMergeCheckout = gitContext.isWorktree;
    const visibleDeliveryMode: AutopilotDeliveryMode =
        policy.delivery.mode === 'merge-checkout' && !showMergeCheckout
            ? 'keep'
            : (policy.delivery.mode === 'push' || policy.delivery.mode === 'pr') && !showRemoteOptions
              ? 'keep'
              : policy.delivery.mode;

    const configure = (roleId: 'review' | 'design') => {
        overlay?.close();
        onConfigureRole?.(roleId);
    };

    const setLevel = (level: AutopilotLevel) => onChange(applyAutopilotPreset(policy, level));

    const updateReview = (key: 'code' | 'visual', checked: boolean) => {
        const base = activeBase(policy);
        onChange({
            ...base,
            review: { ...base.review, [key]: checked },
        });
    };

    const updateDeliveryMode = (mode: AutopilotDeliveryMode) => {
        const base = activeBase(policy);
        onChange({
            ...base,
            delivery: { ...base.delivery, mode },
        });
    };

    const updateTriage = (patch: Partial<AutopilotPolicy['delivery']['triage']>) => {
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
        <div className={styles.root} data-level={policy.level}>
            <div className={styles.header}>
                <div className={styles.headerTop}>
                    <span className={styles.headerTitle}>
                        <AutopilotIcon size={14} className={styles.headerIcon} aria-hidden="true" />
                        <Text variant="sm" weight="medium">
                            {m.desktop_conversation_autopilot()}
                        </Text>
                    </span>
                    <ToggleButtonGroup
                        size="xs"
                        aria-label={m.desktop_conversation_autopilot()}
                        selectedKeys={[policy.level]}
                        onSelectionChange={keys => {
                            const next = [...keys][0];
                            if (next === 'off' || next === 'safe' || next === 'full') setLevel(next);
                        }}
                    >
                        <ToggleButtonGroupItem value="off">{m.desktop_conversation_off()}</ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="safe">{m.desktop_autopilot_safe()}</ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="full">{m.desktop_autopilot_full()}</ToggleButtonGroupItem>
                    </ToggleButtonGroup>
                </div>
                <Text variant="xs" color="secondary" className={styles.headerHint}>
                    {hintOf(policy.level)}
                </Text>
            </div>

            <Separator />

            <div className={styles.section} data-muted={isOff || undefined}>
                <div className={styles.sectionHeader}>
                    <Text variant="xs" weight="medium" color="secondary">
                        {m.desktop_autopilot_review_section()}
                    </Text>
                    {onConfigureRole && (
                        <Button size="xs" variant="inline" onPress={() => configure('review')}>
                            {m.desktop_autopilot_configure_role()}
                        </Button>
                    )}
                </div>
                <div className={styles.list}>
                    <Checkbox
                        size="sm"
                        className={styles.rowControl}
                        isSelected={policy.review.code}
                        onChange={checked => updateReview('code', checked)}
                    >
                        {m.desktop_autopilot_code_review()}
                    </Checkbox>
                    <Checkbox
                        size="sm"
                        className={styles.rowControl}
                        isSelected={policy.review.visual}
                        onChange={checked => updateReview('visual', checked)}
                    >
                        {m.desktop_autopilot_visual_review()}
                    </Checkbox>
                </div>
            </div>

            {showDelivery && (
                <>
                    <Separator />
                    <div className={styles.section} data-muted={isOff || undefined}>
                        <div className={styles.sectionHeader}>
                            <Text variant="xs" weight="medium" color="secondary">
                                {m.desktop_autopilot_delivery_section()}
                            </Text>
                        </div>
                        <RadioGroup
                            size="sm"
                            className={styles.list}
                            aria-label={m.desktop_autopilot_delivery_section()}
                            value={visibleDeliveryMode}
                            onChange={value => {
                                if (
                                    value === 'keep' ||
                                    value === 'push' ||
                                    value === 'merge-checkout' ||
                                    value === 'pr'
                                ) {
                                    updateDeliveryMode(value);
                                }
                            }}
                        >
                            <Radio value="keep" className={styles.rowControl}>
                                {m.desktop_autopilot_keep_here()}
                            </Radio>
                            {showRemoteOptions && (
                                <Radio value="push" className={styles.rowControl}>
                                    {m.desktop_autopilot_push()}
                                </Radio>
                            )}
                            {showMergeCheckout && (
                                <Radio value="merge-checkout" className={styles.rowControl}>
                                    {m.desktop_autopilot_merge_into({
                                        branch: gitContext.targetBranch || 'main',
                                    })}
                                </Radio>
                            )}
                            {showRemoteOptions && (
                                <Radio value="pr" className={styles.rowControl}>
                                    {m.desktop_autopilot_open_pr()}
                                </Radio>
                            )}
                        </RadioGroup>

                        {showRemoteOptions && visibleDeliveryMode === 'pr' && (
                            <div className={styles.prBranch}>
                                <Checkbox
                                    size="sm"
                                    className={styles.rowControl}
                                    isSelected={policy.delivery.triage.enabled}
                                    onChange={enabled => updateTriage({ enabled })}
                                >
                                    {m.desktop_autopilot_triage_pr()}
                                </Checkbox>

                                {policy.delivery.triage.enabled && (
                                    <div className={styles.triageNested}>
                                        <div className={styles.commentsRow}>
                                            <ToggleButtonGroup
                                                size="xs"
                                                aria-label={m.desktop_autopilot_triage_pr()}
                                                selectedKeys={[policy.delivery.triage.comments]}
                                                onSelectionChange={keys => {
                                                    const next = [...keys][0];
                                                    if (next === 'bots' || next === 'all') {
                                                        updateTriage({
                                                            comments: next as AutopilotTriageComments,
                                                        });
                                                    }
                                                }}
                                            >
                                                <ToggleButtonGroupItem value="bots">
                                                    {m.desktop_autopilot_triage_comments_bots()}
                                                </ToggleButtonGroupItem>
                                                <ToggleButtonGroupItem value="all">
                                                    {m.desktop_autopilot_triage_comments_all()}
                                                </ToggleButtonGroupItem>
                                            </ToggleButtonGroup>
                                        </div>
                                        <Checkbox
                                            size="sm"
                                            className={styles.rowControl}
                                            isSelected={policy.delivery.triage.autoReply}
                                            onChange={autoReply => updateTriage({ autoReply })}
                                        >
                                            {m.desktop_autopilot_auto_reply()}
                                        </Checkbox>
                                    </div>
                                )}

                                <div className={styles.mergeRow}>
                                    <Text variant="sm">{m.desktop_autopilot_merge_when_ready()}</Text>
                                    <Switch
                                        size="sm"
                                        className={styles.mergeSwitch}
                                        aria-label={m.desktop_autopilot_merge_when_ready()}
                                        isSelected={policy.delivery.triage.mergeWhenReady}
                                        onChange={mergeWhenReady => updateTriage({ mergeWhenReady })}
                                    />
                                </div>
                            </div>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}

const AutopilotPopoverWithGit = observer(function AutopilotPopoverWithGit({
    policy,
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
