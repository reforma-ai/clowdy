import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { OverlayTriggerStateContext } from '@clowdy/components/Popover';
import { Radio, RadioGroup } from '@clowdy/components/Radio';
import { Separator } from '@clowdy/components/Separator';
import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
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
        <div className={styles.root}>
            <div className={styles.header}>
                <Text variant="sm" weight="medium">
                    {m.desktop_conversation_autopilot()}
                </Text>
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

            <div className={cn(styles.section, isOff && styles.muted)}>
                <Text variant="xs" weight="medium" color="secondary" className={styles.sectionTitle}>
                    {m.desktop_autopilot_review_section()}
                </Text>
                <div className={styles.tree}>
                    <div className={styles.row}>
                        <Checkbox
                            size="sm"
                            isSelected={policy.review.code}
                            onChange={checked => updateReview('code', checked)}
                        >
                            {m.desktop_autopilot_code_review()}
                        </Checkbox>
                        {onConfigureRole && (
                            <Button size="xs" variant="inline" onPress={() => configure('review')}>
                                {m.desktop_autopilot_configure_role()}
                            </Button>
                        )}
                    </div>
                    <div className={styles.row}>
                        <Checkbox
                            size="sm"
                            isSelected={policy.review.visual}
                            onChange={checked => updateReview('visual', checked)}
                        >
                            {m.desktop_autopilot_visual_review()}
                        </Checkbox>
                        {onConfigureRole && (
                            <Button size="xs" variant="inline" onPress={() => configure('design')}>
                                {m.desktop_autopilot_configure_role()}
                            </Button>
                        )}
                    </div>
                </div>
            </div>

            {showDelivery && (
                <>
                    <Separator />
                    <div className={cn(styles.section, isOff && styles.muted)}>
                        <Text variant="xs" weight="medium" color="secondary" className={styles.sectionTitle}>
                            {m.desktop_autopilot_delivery_section()}
                        </Text>
                        <div className={styles.tree}>
                            <RadioGroup
                                size="sm"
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
                                <div className={styles.row}>
                                    <Radio value="keep">{m.desktop_autopilot_keep_here()}</Radio>
                                </div>
                                {showRemoteOptions && (
                                    <div className={styles.row}>
                                        <Radio value="push">{m.desktop_autopilot_push()}</Radio>
                                    </div>
                                )}
                                {showMergeCheckout && (
                                    <div className={styles.row}>
                                        <Radio value="merge-checkout">
                                            {m.desktop_autopilot_merge_into({
                                                branch: gitContext.targetBranch || 'main',
                                            })}
                                        </Radio>
                                    </div>
                                )}
                                {showRemoteOptions && (
                                    <div className={styles.row}>
                                        <Radio value="pr">{m.desktop_autopilot_open_pr()}</Radio>
                                    </div>
                                )}
                            </RadioGroup>

                            {showRemoteOptions && visibleDeliveryMode === 'pr' && (
                                <div className={styles.subTree}>
                                    <div className={styles.row}>
                                        <Checkbox
                                            size="sm"
                                            isSelected={policy.delivery.triage.enabled}
                                            onChange={enabled => updateTriage({ enabled })}
                                        >
                                            {m.desktop_autopilot_triage_pr()}
                                        </Checkbox>
                                    </div>
                                    {policy.delivery.triage.enabled && (
                                        <div className={styles.subTree}>
                                            <div className={styles.filterRow}>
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
                                            <div className={styles.row}>
                                                <Checkbox
                                                    size="sm"
                                                    isSelected={policy.delivery.triage.autoReply}
                                                    onChange={autoReply => updateTriage({ autoReply })}
                                                >
                                                    {m.desktop_autopilot_auto_reply()}
                                                </Checkbox>
                                            </div>
                                        </div>
                                    )}
                                    <div className={styles.row}>
                                        <Checkbox
                                            size="sm"
                                            isSelected={policy.delivery.triage.mergeWhenReady}
                                            onChange={mergeWhenReady => updateTriage({ mergeWhenReady })}
                                        >
                                            {m.desktop_autopilot_merge_when_ready()}
                                        </Checkbox>
                                    </div>
                                </div>
                            )}
                        </div>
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
