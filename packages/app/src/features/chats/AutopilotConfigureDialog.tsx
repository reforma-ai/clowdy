import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem, Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { Switch, SwitchIndicator } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { EditSquare, Merge, Reply, Robot, Shield, ShieldCheck, Sliders, Unlock, User } from '@clowdy/icons/14';
import {
    type AutopilotCiWake,
    type AutopilotDeliveryMode,
    type AutopilotLevel,
    type AutopilotLevelProfiles,
    type AutopilotPolicy,
    type AutopilotPreferences,
    type AutopilotTriagePolicy,
    applyAutopilotLevel,
    clampAutopilotPolicyForLevel,
    defaultAutopilotCiWake,
    defaultAutopilotContinueTasks,
    defaultAutopilotGrillTimeoutMinutes,
    defaultAutopilotPermissions,
    defaultAutopilotPolicy,
    type GlobalPermissionPresetId,
    preferencesFromAutopilotPolicy,
    resolveAutopilotTriage,
    resolveSpaceAutopilotProfiles,
} from '@clowdy/protocol';
import { useState } from 'react';

import { isProtectedBranch } from '../changes/changesActions';
import styles from './AutopilotConfigureDialog.module.css';
import {
    type AutopilotGitContext,
    autopilotLevelLabel,
    autopilotModeDescription,
    autopilotPermissionDescription,
    autopilotPermissionName,
    triageSummaryLabel,
    triageTags,
} from './autopilotPolicyDisplay';

import type { Selection } from 'react-aria-components';

export interface AutopilotConfigureDialogOptions {
    initialLevel?: AutopilotLevel;
    activePolicy?: AutopilotPolicy;
    profiles?: Partial<AutopilotLevelProfiles>;
    spaceProfiles?: Partial<AutopilotLevelProfiles>;
    spaceName?: string;
    gitContext?: AutopilotGitContext;
    onChangeActivePolicy?: (next: AutopilotPolicy) => void;
    onSaveProfiles: (next: Partial<AutopilotLevelProfiles>) => Promise<boolean> | void;
    onApplyToAllSpaces?: (level: AutopilotLevel, preferences: AutopilotPreferences) => Promise<boolean> | void;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}

const LEVELS: readonly AutopilotLevel[] = ['off', 'safe', 'full'];
const TRIAGE_KEYS = ['conflicts', 'bots', 'humans', 'autoReply'] as const;

const PERMISSION_ICONS = {
    ask: Shield,
    'accept-edits': EditSquare,
    auto: ShieldCheck,
    full: Unlock,
} satisfies Record<GlobalPermissionPresetId, typeof EditSquare>;

function allowedPermissionsForLevel(current?: GlobalPermissionPresetId): GlobalPermissionPresetId[] {
    const base: GlobalPermissionPresetId[] = ['accept-edits', 'auto', 'full'];
    return current === 'ask' ? ['ask', ...base] : base;
}

function initialDraftProfiles(profiles: Partial<AutopilotLevelProfiles> | undefined): Partial<AutopilotLevelProfiles> {
    return { ...profiles };
}

export function openAutopilotConfigureDialog(options: AutopilotConfigureDialogOptions): void {
    openFormDialog({
        width: 500,
        layer: 'confirm',
        component: <AutopilotConfigureContent {...options} />,
    });
}

function AutopilotConfigureContent({
    initialLevel,
    activePolicy,
    profiles,
    spaceProfiles,
    spaceName,
    gitContext,
    onChangeActivePolicy,
    onSaveProfiles,
    onApplyToAllSpaces,
    onConfigureRole,
}: AutopilotConfigureDialogOptions) {
    const { modal } = useModalContext();
    const isSpaceScoped = spaceProfiles !== undefined || Boolean(spaceName);
    const [activeTab, setActiveTab] = useState<AutopilotLevel>(() => initialLevel ?? activePolicy?.level ?? 'safe');
    const [globalBaseProfiles, setGlobalBaseProfiles] = useState<Partial<AutopilotLevelProfiles> | undefined>(
        () => profiles
    );
    const [draftProfiles, setDraftProfiles] = useState<Partial<AutopilotLevelProfiles>>(() =>
        initialDraftProfiles(isSpaceScoped ? spaceProfiles : profiles)
    );
    const [applying, setApplying] = useState(false);

    const effectiveProfiles = isSpaceScoped
        ? resolveSpaceAutopilotProfiles(globalBaseProfiles, draftProfiles)
        : draftProfiles;
    const basePolicy = activePolicy ?? defaultAutopilotPolicy(activeTab);
    const tabPolicy = applyAutopilotLevel(basePolicy, activeTab, effectiveProfiles);
    const grillEnabled = tabPolicy.grill ?? activeTab !== 'full';
    const grillTimeoutMinutes = tabPolicy.grillTimeoutMinutes ?? defaultAutopilotGrillTimeoutMinutes(activeTab);
    const continueTasksEnabled = tabPolicy.continueTasks ?? defaultAutopilotContinueTasks(activeTab);
    const ciWake = tabPolicy.ciWake ?? defaultAutopilotCiWake(activeTab);
    const selectedPermission = tabPolicy.permissions ?? defaultAutopilotPermissions(activeTab);
    const permissionChoices = allowedPermissionsForLevel(selectedPermission).map(id => {
        const Icon = PERMISSION_ICONS[id];
        return {
            id,
            label: autopilotPermissionName(id),
            description: autopilotPermissionDescription(id),
            icon: <Icon aria-hidden="true" />,
        };
    });

    const showDelivery = gitContext ? gitContext.isRepository : true;
    const showMergeCheckout = gitContext ? gitContext.isWorktree : true;
    const showRemoteOptions = gitContext ? gitContext.hasRemote : true;
    const targetBranch = gitContext?.targetBranch || 'main';
    const baseBranch = gitContext?.baseBranch || 'main';
    const targetIsBaseWithRemote =
        showMergeCheckout &&
        isProtectedBranch({
            branch: gitContext?.targetBranch,
            protectedBranch: gitContext?.baseBranch,
            hasOrigin: showRemoteOptions,
        });
    const visibleDeliveryMode: AutopilotDeliveryMode =
        tabPolicy.delivery.mode === 'merge-checkout' && !showMergeCheckout
            ? 'keep'
            : tabPolicy.delivery.mode === 'pr' && (!showRemoteOptions || activeTab === 'off')
              ? 'keep'
              : tabPolicy.delivery.mode;
    const triage = resolveAutopilotTriage(tabPolicy.delivery.triage);
    const showTriage = activeTab !== 'off' && showDelivery && showRemoteOptions && visibleDeliveryMode === 'pr';
    const showCiWake = showDelivery && showRemoteOptions;
    const ciWakeItems: { id: AutopilotCiWake; label: string; description: string }[] = [
        {
            id: 'off',
            label: m.desktop_autopilot_ci_wake_off(),
            description: m.desktop_autopilot_ci_wake_off_description(),
        },
        {
            id: 'failures',
            label: m.desktop_autopilot_ci_wake_failures(),
            description: m.desktop_autopilot_ci_wake_failures_description(),
        },
        {
            id: 'all',
            label: m.desktop_autopilot_ci_wake_all(),
            description: m.desktop_autopilot_ci_wake_all_description(),
        },
    ];
    const fullTriageSummary =
        triageTags(triage).length > 0 ? triageTags(triage).join(', ') : m.desktop_conversation_off();
    const triageSummary = triageSummaryLabel(triage);
    const mergeProtectedNote =
        activeTab === 'off'
            ? m.desktop_autopilot_merge_protected_off({ branch: targetBranch })
            : activeTab === 'safe'
              ? m.desktop_autopilot_merge_protected_safe({ branch: targetBranch })
              : m.desktop_autopilot_merge_protected_full({ branch: targetBranch });

    const deliveryItems = [
        {
            id: 'none',
            label: m.desktop_autopilot_no_commit(),
            description: m.desktop_autopilot_no_commit_description(),
        },
        {
            id: 'keep',
            label: m.desktop_autopilot_keep_here(),
            description: m.desktop_autopilot_keep_here_description(),
        },
        ...(showMergeCheckout
            ? [
                  {
                      id: 'merge-checkout',
                      label: m.desktop_autopilot_merge_into({ branch: targetBranch }),
                      description: targetIsBaseWithRemote
                          ? mergeProtectedNote
                          : m.desktop_autopilot_merge_into_description({ branch: targetBranch }),
                  },
              ]
            : []),
        ...(activeTab !== 'off' && showRemoteOptions
            ? [
                  {
                      id: 'pr',
                      label: m.desktop_autopilot_open_pr({ branch: baseBranch }),
                      description: m.desktop_autopilot_open_pr_description(),
                  },
                  ...(activeTab === 'full'
                      ? [
                            {
                                id: 'pr-merge',
                                label: m.desktop_autopilot_open_and_auto_merge_pr(),
                                description: m.desktop_autopilot_open_and_auto_merge_pr_description(),
                            },
                        ]
                      : []),
              ]
            : []),
    ];
    const selectedDeliveryKey =
        visibleDeliveryMode === 'pr' ? (triage.mergeWhenReady ? 'pr-merge' : 'pr') : visibleDeliveryMode;
    const selectedTriageKeys = new Set(TRIAGE_KEYS.filter(key => triage[key]));

    const updateTabPolicy = (nextRaw: AutopilotPolicy) => {
        const clamped = clampAutopilotPolicyForLevel(nextRaw);
        const nextProfiles: Partial<AutopilotLevelProfiles> = {
            ...draftProfiles,
            [activeTab]: preferencesFromAutopilotPolicy(clamped),
        };
        setDraftProfiles(nextProfiles);
        void onSaveProfiles(nextProfiles);
        if (activePolicy && activeTab === activePolicy.level) {
            onChangeActivePolicy?.(clamped);
        }
    };

    const configureRole = (roleId: 'review' | 'design') => {
        modal.close(false);
        onConfigureRole?.(roleId);
    };

    return (
        <DialogLayout
            title={m.desktop_conversation_autopilot()}
            description={m.desktop_autopilot_configure_description()}
        >
            <div className={styles.body}>
                <ToggleButtonGroup
                    variant="filled"
                    size="sm"
                    fullWidth
                    className={styles.tabs}
                    aria-label={m.desktop_conversation_autopilot()}
                    selectedKeys={[activeTab]}
                    onSelectionChange={keys => {
                        const selected = [...keys][0];
                        if (selected === 'off' || selected === 'safe' || selected === 'full') {
                            setActiveTab(selected);
                        }
                    }}
                >
                    {LEVELS.map(level => (
                        <ToggleButtonGroupItem key={level} value={level}>
                            {autopilotLevelLabel(level)}
                        </ToggleButtonGroupItem>
                    ))}
                </ToggleButtonGroup>

                <Text as="p" variant="sm" color="secondary" className={styles.tabDescription}>
                    {autopilotModeDescription(activeTab)}
                </Text>

                <div className={styles.card}>
                    <div className={styles.row}>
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
                            isSelected={grillEnabled}
                            onChange={checked => updateTabPolicy({ ...tabPolicy, grill: checked })}
                        />
                    </div>

                    {grillEnabled && (
                        <div className={styles.row}>
                            <div className={styles.rowHeading}>
                                <Text variant="md" weight="medium">
                                    {m.desktop_autopilot_grill_timeout()}
                                </Text>
                                <Text variant="xs" color="secondary">
                                    {m.desktop_autopilot_grill_timeout_description()}
                                </Text>
                            </div>
                            <div className={styles.timeoutControlWrap}>
                                <Input
                                    size="sm"
                                    variant="filled"
                                    type="number"
                                    minValue={0}
                                    maxValue={1440}
                                    aria-label={m.desktop_autopilot_grill_timeout()}
                                    value={grillTimeoutMinutes}
                                    onChange={value => {
                                        const nextMinutes = Number.isFinite(value)
                                            ? Math.max(0, Math.min(1440, Math.floor(value)))
                                            : 0;
                                        updateTabPolicy({ ...tabPolicy, grillTimeoutMinutes: nextMinutes });
                                    }}
                                />
                            </div>
                        </div>
                    )}

                    <div className={styles.row}>
                        <div className={styles.rowHeading}>
                            <Text variant="md" weight="medium">
                                {m.desktop_autopilot_continue_tasks()}
                            </Text>
                            <Text variant="xs" color="secondary">
                                {m.desktop_autopilot_continue_tasks_description()}
                            </Text>
                        </div>
                        <Switch
                            size="sm"
                            aria-label={m.desktop_autopilot_continue_tasks()}
                            isSelected={continueTasksEnabled}
                            onChange={checked => updateTabPolicy({ ...tabPolicy, continueTasks: checked })}
                        />
                    </div>

                    <div className={styles.row}>
                        <div className={styles.rowHeading}>
                            <Text variant="md" weight="medium">
                                {m.desktop_autopilot_run_tests()}
                            </Text>
                            <Text variant="xs" color="secondary">
                                {m.desktop_autopilot_run_tests_description()}
                            </Text>
                        </div>
                        <Switch
                            size="sm"
                            aria-label={m.desktop_autopilot_run_tests()}
                            isSelected={tabPolicy.tests !== false}
                            onChange={checked => updateTabPolicy({ ...tabPolicy, tests: checked })}
                        />
                    </div>

                    <div className={styles.row}>
                        <div className={styles.rowHeading}>
                            <div className={styles.labelGroup}>
                                <Text variant="md" weight="medium">
                                    {m.desktop_autopilot_code_review()}
                                </Text>
                                {onConfigureRole && (
                                    <Button
                                        size="xs"
                                        iconOnly
                                        variant="filling"
                                        color="secondary"
                                        className={styles.configureRoleBtn}
                                        aria-label={`${m.desktop_autopilot_configure_role()}: ${m.desktop_autopilot_code_review()}`}
                                        tooltip={m.desktop_autopilot_configure_role()}
                                        onPress={() => configureRole('review')}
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
                            isSelected={tabPolicy.review.code}
                            onChange={checked =>
                                updateTabPolicy({ ...tabPolicy, review: { ...tabPolicy.review, code: checked } })
                            }
                        />
                    </div>

                    <div className={styles.row}>
                        <div className={styles.rowHeading}>
                            <div className={styles.labelGroup}>
                                <Text variant="md" weight="medium">
                                    {m.desktop_autopilot_visual_review()}
                                </Text>
                                {onConfigureRole && (
                                    <Button
                                        size="xs"
                                        iconOnly
                                        variant="filling"
                                        color="secondary"
                                        className={styles.configureRoleBtn}
                                        aria-label={`${m.desktop_autopilot_configure_role()}: ${m.desktop_autopilot_visual_review()}`}
                                        tooltip={m.desktop_autopilot_configure_role()}
                                        onPress={() => configureRole('design')}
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
                            isSelected={tabPolicy.review.visual}
                            onChange={checked =>
                                updateTabPolicy({ ...tabPolicy, review: { ...tabPolicy.review, visual: checked } })
                            }
                        />
                    </div>

                    {showDelivery && (
                        <div className={styles.row}>
                            <div className={styles.rowHeading}>
                                <Text variant="md" weight="medium">
                                    {m.desktop_autopilot_delivery_section()}
                                </Text>
                                <Text variant="xs" color="secondary">
                                    {m.desktop_autopilot_delivery_description()}
                                </Text>
                                {targetIsBaseWithRemote && visibleDeliveryMode === 'merge-checkout' && (
                                    <Text variant="xs" color="warning">
                                        {mergeProtectedNote}
                                    </Text>
                                )}
                            </div>
                            <div className={styles.controlWrap}>
                                <Select
                                    size="sm"
                                    variant="filled"
                                    aria-label={m.desktop_autopilot_delivery_section()}
                                    popoverClassName={styles.selectPopover}
                                    valueDisplay="text"
                                    items={deliveryItems}
                                    selectedKey={selectedDeliveryKey}
                                    onSelectionChange={(key: unknown) => {
                                        const mode: AutopilotDeliveryMode =
                                            key === 'none'
                                                ? 'none'
                                                : key === 'merge-checkout'
                                                  ? 'merge-checkout'
                                                  : key === 'pr' || key === 'pr-merge'
                                                    ? 'pr'
                                                    : 'keep';
                                        const mergeWhenReady = key === 'pr-merge';
                                        updateTabPolicy({
                                            ...tabPolicy,
                                            delivery: {
                                                mode,
                                                triage: resolveAutopilotTriage({
                                                    ...triage,
                                                    mergeWhenReady,
                                                }),
                                            },
                                        });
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
                            </div>
                        </div>
                    )}

                    {showTriage && (
                        <div className={styles.row}>
                            <div className={styles.rowHeading}>
                                <Text variant="md" weight="medium">
                                    {m.desktop_autopilot_triage_pr()}
                                </Text>
                                <Text variant="xs" color="secondary">
                                    {m.desktop_autopilot_triage_description()}
                                </Text>
                            </div>
                            <div className={styles.controlWrap}>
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
                                        className={styles.selectPopover}
                                    >
                                        <Menu
                                            size="sm"
                                            aria-label={m.desktop_autopilot_triage_pr()}
                                            selectionMode="multiple"
                                            selectionAppearance="control"
                                            selectedKeys={selectedTriageKeys}
                                            onSelectionChange={(keys: Selection) => {
                                                const selected =
                                                    keys === 'all'
                                                        ? new Set<string>(TRIAGE_KEYS)
                                                        : new Set([...keys].map(String));
                                                const nextTriage: AutopilotTriagePolicy = {
                                                    ...triage,
                                                    conflicts: selected.has('conflicts'),
                                                    bots: selected.has('bots'),
                                                    humans: selected.has('humans'),
                                                    autoReply:
                                                        activeTab === 'full' ||
                                                        (activeTab === 'safe' && !selected.has('humans'))
                                                            ? selected.has('autoReply')
                                                            : false,
                                                };
                                                updateTabPolicy({
                                                    ...tabPolicy,
                                                    delivery: {
                                                        ...tabPolicy.delivery,
                                                        mode: 'pr',
                                                        triage: resolveAutopilotTriage(nextTriage),
                                                    },
                                                });
                                            }}
                                        >
                                            <MenuItem
                                                id="conflicts"
                                                shouldCloseOnSelect={false}
                                                icon={<Merge aria-hidden="true" />}
                                                endAffix={<SwitchIndicator isSelected={triage.conflicts} />}
                                                text={m.desktop_autopilot_triage_conflicts_action()}
                                            />
                                            <MenuItem
                                                id="bots"
                                                shouldCloseOnSelect={false}
                                                icon={<Robot aria-hidden="true" />}
                                                endAffix={<SwitchIndicator isSelected={triage.bots} />}
                                                text={m.desktop_autopilot_triage_bots_action()}
                                            />
                                            <MenuItem
                                                id="humans"
                                                shouldCloseOnSelect={false}
                                                icon={<User aria-hidden="true" />}
                                                endAffix={<SwitchIndicator isSelected={triage.humans} />}
                                                text={m.desktop_autopilot_triage_humans_action()}
                                            />
                                            {(activeTab === 'full' || (activeTab === 'safe' && !triage.humans)) && (
                                                <>
                                                    <MenuSeparator />
                                                    <MenuItem
                                                        id="autoReply"
                                                        shouldCloseOnSelect={false}
                                                        icon={<Reply aria-hidden="true" />}
                                                        endAffix={<SwitchIndicator isSelected={triage.autoReply} />}
                                                        text={m.desktop_autopilot_triage_auto_reply_action()}
                                                    />
                                                </>
                                            )}
                                        </Menu>
                                    </Popover>
                                </MenuTrigger>
                            </div>
                        </div>
                    )}

                    {showCiWake && (
                        <div className={styles.row}>
                            <div className={styles.rowHeading}>
                                <Text variant="md" weight="medium">
                                    {m.desktop_autopilot_ci_wake()}
                                </Text>
                                <Text variant="xs" color="secondary">
                                    {m.desktop_autopilot_ci_wake_description()}
                                </Text>
                            </div>
                            <div className={styles.controlWrap}>
                                <Select
                                    size="sm"
                                    variant="filled"
                                    aria-label={m.desktop_autopilot_ci_wake()}
                                    popoverClassName={styles.selectPopover}
                                    valueDisplay="text"
                                    items={ciWakeItems}
                                    selectedKey={ciWake}
                                    onSelectionChange={(key: unknown) => {
                                        if (key === 'off' || key === 'failures' || key === 'all') {
                                            updateTabPolicy({ ...tabPolicy, ciWake: key });
                                        }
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
                            </div>
                        </div>
                    )}

                    <div className={styles.row}>
                        <div className={styles.rowHeading}>
                            <Text variant="md" weight="medium">
                                {m.desktop_settings_copy_agent_permissions()}
                            </Text>
                            <Text variant="xs" color="secondary">
                                {m.desktop_settings_extra_what_agents_may_do_without_asking_you()}
                            </Text>
                        </div>
                        <div className={styles.controlWrap}>
                            <Select
                                size="sm"
                                variant="filled"
                                aria-label={m.desktop_settings_copy_agent_permissions()}
                                popoverClassName={styles.selectPopover}
                                valueDisplay="text"
                                items={permissionChoices}
                                selectedKey={selectedPermission}
                                onSelectionChange={(key: unknown) => {
                                    if (key === 'ask' || key === 'accept-edits' || key === 'auto' || key === 'full') {
                                        updateTabPolicy({ ...tabPolicy, permissions: key });
                                    }
                                }}
                            >
                                {item => (
                                    <ListBoxItem id={item.id} text={item.label} icon={item.icon} stacked>
                                        <Text slot="label">{item.label}</Text>
                                        <Text slot="description" className={styles.optionDescription}>
                                            {item.description}
                                        </Text>
                                    </ListBoxItem>
                                )}
                            </Select>
                        </div>
                    </div>
                </div>

                {(spaceName || onApplyToAllSpaces) && (
                    <div className={styles.footer}>
                        {spaceName && (
                            <Text as="p" variant="xs" color="secondary" className={styles.scopeNotice}>
                                {m.desktop_autopilot_space_scope_notice({ space: spaceName })}
                            </Text>
                        )}
                        {onApplyToAllSpaces && (
                            <Button
                                size="sm"
                                variant="filling"
                                color="secondary"
                                isDisabled={applying}
                                isPending={applying}
                                onPress={() => {
                                    const modeLabel = autopilotLevelLabel(activeTab);
                                    const activePrefs = preferencesFromAutopilotPolicy(
                                        clampAutopilotPolicyForLevel(tabPolicy)
                                    );
                                    openConfirmModal({
                                        title: m.desktop_autopilot_apply_all_confirm_title({ mode: modeLabel }),
                                        message: m.desktop_autopilot_apply_all_confirm_message({
                                            mode: modeLabel,
                                            space: spaceName || m.desktop_autopilot_this_space(),
                                        }),
                                        confirmLabel: m.desktop_autopilot_apply_to_all_spaces(),
                                        confirmColor: 'primary',
                                        onConfirm: async () => {
                                            setApplying(true);
                                            try {
                                                const ok = await onApplyToAllSpaces(activeTab, activePrefs);
                                                if (ok !== false) {
                                                    setGlobalBaseProfiles(prev => ({
                                                        ...prev,
                                                        [activeTab]: activePrefs,
                                                    }));
                                                    setDraftProfiles(prev => ({
                                                        ...prev,
                                                        [activeTab]: activePrefs,
                                                    }));
                                                    toast.success({
                                                        message: m.desktop_autopilot_apply_all_done({
                                                            mode: modeLabel,
                                                        }),
                                                    });
                                                }
                                            } finally {
                                                setApplying(false);
                                            }
                                        },
                                    });
                                }}
                            >
                                {m.desktop_autopilot_apply_to_all_spaces()}
                            </Button>
                        )}
                    </div>
                )}
            </div>
        </DialogLayout>
    );
}
