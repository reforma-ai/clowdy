import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import {
    delegationProfiles,
    delegationRoleMessages,
    isLegacyDelegationRole,
    RUN_CONCURRENCY_MAX,
    removeDelegationRole,
} from '@clowdy/protocol';
import { toJS } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef, useState } from 'react';

import { displayError, i18nDaemon } from '../../shared/i18nDaemon';
import { useRootStore } from '../../stores';
import { daemonCommand, useTargetTransport } from '../../stores/daemonScope';
import { devicePreferences } from '../../stores/devicePreferences';
import { useOrganizationRoles } from './organization/useOrganizationRoles';
import { RoleList } from './roles/RoleList';
import { SharedAgentSwitch } from './SharedAgentSwitch';

import type { DelegationRoleProfile, DelegationSettings } from '@clowdy/protocol';

const LIMITS = [
    {
        key: 'maxRuns',
        get title() {
            return m.desktop_settings_delegation_parallel_runs();
        },
        get description() {
            return m.desktop_settings_delegation_parallel_runs_desc();
        },
    },
    {
        key: 'maxRunsPerProvider',
        get title() {
            return m.desktop_settings_delegation_parallel_runs_per_provider();
        },
        get description() {
            return m.desktop_settings_delegation_parallel_runs_per_provider_desc();
        },
    },
    {
        key: 'maxActiveThreads',
        get title() {
            return m.desktop_settings_delegation_active_threads();
        },
        get description() {
            return m.desktop_settings_delegation_active_threads_desc();
        },
    },
    {
        key: 'maxThreads',
        get title() {
            return m.desktop_settings_delegation_total_threads();
        },
        get description() {
            return m.desktop_settings_delegation_total_threads_desc();
        },
    },
    {
        key: 'maxThreadDepth',
        get title() {
            return m.desktop_settings_delegation_depth();
        },
        get description() {
            return m.desktop_settings_delegation_depth_desc();
        },
    },
] as const;
type LimitKey = (typeof LIMITS)[number]['key'];
type Limits = Partial<Record<LimitKey, number>> & { maxProcesses?: number };
const isRunLimit = (key: LimitKey): key is 'maxRuns' | 'maxRunsPerProvider' =>
    key === 'maxRuns' || key === 'maxRunsPerProvider';

export const DelegationPage = observer(function DelegationPage() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [settings, setSettings] = useState<DelegationSettings>();
    const roles = useMemo(() => (settings ? delegationProfiles(settings) : undefined), [settings]);
    // The account says whether its server keeps roles for the Organizations. An older one leaves them all to the devices.
    const account = root.webAuth?.session;
    const organizationId = account && root.lastAccountRead(account.backendId, account.userId)?.organizations.at(0)?.id;
    const hasOrganizationRoles = useOrganizationRoles(organizationId).status === 'ready';
    const limited = (roles ?? []).filter(role => role.deny || role.context || role.contextPolicy);
    const [limits, setLimits] = useState<Limits>();
    const [workflowLimit, setWorkflowLimit] = useState<number>();
    const [savingWorkflowLimit, setSavingWorkflowLimit] = useState(false);
    const savingWorkflowRef = useRef(false);
    const [savingLimits, setSavingLimits] = useState<Set<LimitKey>>(new Set());
    const savingLimitsRef = useRef(new Set<LimitKey>());
    const supportsRunConcurrency = transport.capabilities?.runConcurrencySettings !== false;
    const current = useRef<DelegationSettings | undefined>(undefined);
    const confirmed = useRef<DelegationSettings>({});
    const pending = useRef<Promise<void>>(Promise.resolve());

    useEffect(() => {
        let live = true;
        void transport
            .getRootSnapshot()
            .then(snapshot => {
                if (live) {
                    setLimits({
                        ...snapshot.threadLimits,
                        ...(supportsRunConcurrency && snapshot.runConcurrency),
                    });
                    setWorkflowLimit(snapshot.workflowMaxConcurrentAgents);
                    current.current = snapshot.delegation ?? {};
                    confirmed.current = current.current;
                    setSettings(current.current);
                }
            })
            .catch(error => {
                toast.error({ message: displayError(error) });
            });
        return () => {
            live = false;
        };
    }, [transport, supportsRunConcurrency]);

    // The account's settings reach the device while the page is open. An edit under way is newer.
    const delivered = root.sessionForTransport(transport)?.delegation;
    useEffect(() => {
        if (!delivered || !current.current || current.current !== confirmed.current) return;
        const taken = toJS(delivered);
        current.current = taken;
        confirmed.current = taken;
        setSettings(taken);
    }, [delivered]);

    function save(update: (previous: DelegationSettings) => DelegationSettings) {
        if (!current.current) return;
        const next = update(current.current);
        if (next === current.current) return;
        current.current = next;
        setSettings(next);
        pending.current = pending.current
            .then(async () => {
                const result = await daemonCommand(root, transport, { type: 'settings.setDelegation', settings: next });
                if (result.ok) {
                    confirmed.current = next;
                    const session = root.sessionForTransport(transport);
                    session?.setDelegation(next);
                    devicePreferences.choose('delegation', next, session);
                    return;
                }
                toast.error({ message: displayError(result.error) });
                if (current.current === next) {
                    const snapshot = await transport.getRootSnapshot().catch(() => undefined);
                    if (current.current === next) {
                        current.current = snapshot?.delegation ?? confirmed.current;
                        confirmed.current = current.current;
                        setSettings(current.current);
                    }
                }
            })
            .catch(error => {
                toast.error({ message: displayError(error) });
            });
    }

    /** Older versions keep the models of four built-in roles beside the list of roles. */
    function saveRole(role: DelegationRoleProfile, modelsChanged: boolean): boolean {
        const legacy = isLegacyDelegationRole(role.id) ? role.id : undefined;
        const { models: pool, ...fields } = role;
        const saved = { ...fields, ...(!legacy && modelsChanged && { models: pool ?? [] }) };
        save(previous => ({
            ...previous,
            ...(legacy && modelsChanged && { [legacy]: pool ?? [] }),
            profiles: previous.profiles?.some(item => item.id === role.id)
                ? previous.profiles.map(item => {
                      if (item.id !== role.id) return item;
                      const { deny: _deny, context: _context, contextPolicy: _policy, ...kept } = item;
                      return { ...kept, ...saved };
                  })
                : [...(previous.profiles ?? []), saved],
        }));
        return true;
    }

    async function saveLimit(key: LimitKey, value: number) {
        const runLimit = isRunLimit(key);
        if (
            !Number.isSafeInteger(value) ||
            value < 1 ||
            limits?.[key] === undefined ||
            limits[key] === value ||
            (runLimit && value > (limits.maxProcesses ?? RUN_CONCURRENCY_MAX)) ||
            savingLimitsRef.current.has(key)
        ) {
            return;
        }
        savingLimitsRef.current.add(key);
        setSavingLimits(new Set(savingLimitsRef.current));
        try {
            const result = await daemonCommand(
                root,
                transport,
                runLimit
                    ? { type: 'settings.setRunConcurrency', key, value }
                    : { type: 'settings.setThreadLimit', key, value }
            );
            if (result.ok) {
                setLimits(previous => previous && { ...previous, [key]: value });
            } else {
                toast.error({ message: displayError(result.error) });
                const snapshot = await transport.getRootSnapshot().catch(() => undefined);
                const confirmed = runLimit ? snapshot?.runConcurrency?.[key] : snapshot?.threadLimits?.[key];
                if (confirmed === undefined) return;
                setLimits(previous => previous && { ...previous, [key]: confirmed });
            }
        } finally {
            savingLimitsRef.current.delete(key);
            setSavingLimits(new Set(savingLimitsRef.current));
        }
    }

    async function saveWorkflowLimit(value: number) {
        if (!Number.isSafeInteger(value) || value < 1 || value > 64 || savingWorkflowRef.current) return;
        savingWorkflowRef.current = true;
        setSavingWorkflowLimit(true);
        try {
            const result = await daemonCommand(root, transport, { type: 'settings.setWorkflowConcurrency', value });
            if (result.ok) setWorkflowLimit(value);
            else {
                toast.error({ message: displayError(result.error) });
                const snapshot = await transport.getRootSnapshot().catch(() => undefined);
                if (snapshot?.workflowMaxConcurrentAgents !== undefined)
                    setWorkflowLimit(snapshot.workflowMaxConcurrentAgents);
            }
        } finally {
            savingWorkflowRef.current = false;
            setSavingWorkflowLimit(false);
        }
    }

    return (
        <SettingsLayout.Page description={m.desktop_settings_copy_choose_agents_and_limits_for_delegation()}>
            <SettingsLayout.Section
                title={m.desktop_settings_copy_thread_roles()}
                description={
                    hasOrganizationRoles
                        ? [
                              m.org_roles_device_note(),
                              limited.length > 0 &&
                                  m.org_roles_device_denies({
                                      roles: formatList(
                                          limited.map(role =>
                                              i18nDaemon(role.label, delegationRoleMessages(role).labelMessage)
                                          ),
                                          { type: 'conjunction' }
                                      ),
                                  }),
                          ]
                              .filter(Boolean)
                              .join(' ')
                        : devicePreferences.isShared
                          ? m.desktop_settings_window_section_description()
                          : undefined
                }
                searchId="delegation.roles"
            >
                <RoleList
                    roles={roles}
                    onSave={saveRole}
                    onRemove={id => {
                        save(previous => removeDelegationRole(previous, id));
                        return true;
                    }}
                    onRestore={
                        settings?.removedBuiltinRoles?.length
                            ? () => save(previous => ({ ...previous, removedBuiltinRoles: [] }))
                            : undefined
                    }
                    actions={
                        hasOrganizationRoles && (
                            <Button size="sm" onPress={() => root.ui.openOrganizationSettings()}>
                                {m.org_roles_open_organizations()}
                            </Button>
                        )
                    }
                />
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_copy_delegation_limits()} searchId="delegation.limits">
                <SettingsLayout.Card divided>
                    {LIMITS.map(({ key, title, description }) => (
                        <SettingsLayout.Row
                            key={key}
                            searchId={`delegation.${key}`}
                            title={title}
                            description={description}
                            controlWidth
                            footer={
                                savingLimits.has(key)
                                    ? m.desktop_settings_delegation_saving()
                                    : key === 'maxRuns' && limits && limits.maxRuns === undefined
                                      ? m.desktop_settings_delegation_run_limits_unavailable()
                                      : undefined
                            }
                        >
                            <Input
                                type="number"
                                size="sm"
                                minValue={1}
                                maxValue={
                                    isRunLimit(key)
                                        ? (limits?.maxProcesses ?? RUN_CONCURRENCY_MAX)
                                        : Number.MAX_SAFE_INTEGER
                                }
                                aria-label={title}
                                isDisabled={limits?.[key] === undefined || savingLimits.has(key)}
                                value={limits?.[key] ?? Number.NaN}
                                onChange={value => void saveLimit(key, value)}
                            />
                        </SettingsLayout.Row>
                    ))}
                    <SettingsLayout.Row
                        searchId="delegation.concurrent-workers"
                        title={m.desktop_settings_copy_concurrent_workers()}
                        description={m.desktop_settings_copy_workers_each_new_workflow_can_run_at_once()}
                        controlWidth
                        footer={savingWorkflowLimit ? m.desktop_settings_delegation_saving() : undefined}
                    >
                        <Input
                            type="number"
                            size="sm"
                            minValue={1}
                            maxValue={64}
                            aria-label={m.desktop_settings_copy_concurrent_workers()}
                            isDisabled={workflowLimit === undefined || savingWorkflowLimit}
                            value={workflowLimit ?? Number.NaN}
                            onChange={value => void saveWorkflowLimit(value)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_settings_copy_model_usage()} searchId="delegation.model-usage">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        searchId="delegation.prefer-parent-provider"
                        title={m.desktop_settings_copy_prefer_same_provider_as_parent_chat()}
                        description={m.desktop_settings_copy_strongly_favor_the_parent_chat_s_provider_while_allowing_other_configured_models_especially_as_its_usage_limits_approach()}
                    >
                        <Switch
                            size="sm"
                            aria-label={m.desktop_settings_copy_prefer_same_provider_as_parent_chat()}
                            isSelected={settings?.preferParentProvider === true}
                            isDisabled={!settings}
                            onChange={enabled => save(previous => ({ ...previous, preferParentProvider: enabled }))}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        controlWidth
                        searchId="delegation.reduce-usage-at"
                        title={m.desktop_settings_copy_reduce_usage_at()}
                        description={m.desktop_settings_copy_choose_models_less_often_as_their_provider_quota_fills_up()}
                    >
                        <Input
                            type="number"
                            size="sm"
                            minValue={0}
                            maxValue={(settings?.stopUsageAt ?? 100) - 1}
                            suffix="%"
                            aria-label={m.desktop_settings_copy_reduce_usage_at()}
                            isDisabled={!settings}
                            value={settings?.reduceUsageAt ?? 80}
                            onChange={value => {
                                if (
                                    Number.isSafeInteger(value) &&
                                    value >= 0 &&
                                    value < (current.current?.stopUsageAt ?? 100)
                                )
                                    save(previous => ({ ...previous, reduceUsageAt: value }));
                            }}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        controlWidth
                        searchId="delegation.stop-usage-at"
                        title={m.desktop_settings_copy_stop_usage_at()}
                        description={m.desktop_settings_copy_do_not_choose_a_model_whose_provider_quota_reaches_this_level()}
                    >
                        <Input
                            type="number"
                            size="sm"
                            minValue={(settings?.reduceUsageAt ?? 80) + 1}
                            maxValue={100}
                            suffix="%"
                            aria-label={m.desktop_settings_copy_stop_usage_at()}
                            isDisabled={!settings}
                            value={settings?.stopUsageAt ?? 100}
                            onChange={value => {
                                if (
                                    Number.isSafeInteger(value) &&
                                    value <= 100 &&
                                    value > (current.current?.reduceUsageAt ?? 80)
                                )
                                    save(previous => ({ ...previous, stopUsageAt: value }));
                            }}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title={m.desktop_delegation()} searchId="delegation.workflows">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        searchId="delegation.clowdy-workflows"
                        title={m.desktop_settings_copy_clowdy_workflows()}
                        description={m.desktop_settings_copy_allow_agents_to_start_workflows_coordinated_by_clowdy()}
                    >
                        <Switch
                            size="sm"
                            aria-label={m.desktop_settings_copy_clowdy_workflows()}
                            isSelected={settings?.clowdyWorkflows !== false}
                            isDisabled={!settings}
                            onChange={enabled => save(previous => ({ ...previous, clowdyWorkflows: enabled }))}
                        />
                    </SettingsLayout.Row>
                    <SharedAgentSwitch
                        id="nativeWorkflows"
                        searchId="delegation.native-workflows"
                        title={m.desktop_settings_copy_native_workflows()}
                        description={m.desktop_settings_copy_allow_supported_agents_to_start_native_workflows_within_a_run()}
                    />
                    <SharedAgentSwitch
                        id="subagents"
                        searchId="delegation.native-subagents"
                        title={m.desktop_settings_copy_native_subagents()}
                        description={m.desktop_settings_copy_allow_supported_agents_to_start_subagents_within_a_run()}
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
