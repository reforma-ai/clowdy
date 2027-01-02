import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/12';
import { Plus, Sliders } from '@clowdy/icons/14';
import {
    DELEGATION_TOOL_CATEGORIES,
    delegationProfiles,
    delegationRoleMessages,
    isLegacyDelegationRole,
    RUN_CONCURRENCY_MAX,
    removeDelegationRole,
} from '@clowdy/protocol';
import { toJS } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { displayError, i18nDaemon } from '../../shared/i18nDaemon';
import { useAgents, useRootStore } from '../../stores';
import { daemonCommand, useTargetTransport } from '../../stores/daemonScope';
import { devicePreferences } from '../../stores/devicePreferences';
import { ModelPicker, type PickerProvider } from '../chats/ModelPicker';
import { legalEffort, levelLabel, modelRow } from '../chats/modelSelection';
import { useModelChoice } from '../chats/useModelChoice';
import styles from './DelegationPage.module.css';
import { SharedAgentSwitch } from './SharedAgentSwitch';

import type {
    AgentInfo,
    ClaudeNativeToolCategory,
    DelegationRoleProfile,
    DelegationSettings,
    DelegationTool,
    DelegationToolCategory,
    DelegationToolDeny,
} from '@clowdy/protocol';
import type { ModelChoice } from '../chats/modelSelection';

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
type RoleModel = NonNullable<DelegationSettings['default']>[number];
const sameModel = (a: ModelChoice, b: ModelChoice) =>
    a.engine === b.engine && a.model === b.model && a.effort === b.effort;

function roleModelSummary(profile: DelegationRoleProfile, providers: readonly PickerProvider[]): string {
    if (!profile.models?.length)
        return profile.id === 'default'
            ? m.desktop_settings_delegation_inherit_parent()
            : m.desktop_settings_delegation_inherit_default();
    return profile.models
        .map(choice => {
            const models = providers.find(provider => provider.id === choice.engine)?.list.models;
            const model = models && modelRow(models.models, choice.model);
            const effort = model ? legalEffort(model, choice.effort) : choice.effort;
            return [model?.name ?? choice.model, effort && levelLabel(effort)].filter(Boolean).join(' ');
        })
        .join(', ');
}

function RoleModels({
    label,
    selected,
    providers,
    disabled,
    update,
}: {
    label: string;
    selected: RoleModel[];
    providers: readonly PickerProvider[];
    disabled: boolean;
    update: (pool: RoleModel[]) => void;
}) {
    // Keep the add picker anchored to its button while the new model's effort is being adjusted.
    const [draft, setDraft] = useState<ModelChoice>();
    const added = useRef<RoleModel | undefined>(undefined);
    function pick(choice: ModelChoice, previous?: RoleModel, adding = false) {
        if (!choice.model) return;
        const next: RoleModel = { kind: 'model', ...choice, model: choice.model };
        const index = previous ? selected.findIndex(model => sameModel(model, previous)) : -1;
        if (selected.some((model, i) => i !== index && sameModel(model, next))) {
            toast.info({ message: m.desktop_settings_delegation_model_duplicate() });
            return;
        }
        if (index < 0 && !adding) return;
        if (adding) added.current = next;
        update(index < 0 ? [...selected, next] : selected.map((model, i) => (i === index ? next : model)));
    }
    return (
        <div className={styles.modelPool}>
            {selected.map((model, index) => (
                <div className={styles.modelChip} key={index}>
                    <ModelPicker
                        label={m.desktop_settings_delegation_model_select({ role: label })}
                        choice={model}
                        providers={providers}
                        direct
                        disabled={disabled}
                        onPick={choice => pick(choice, model)}
                    />
                    <Button
                        className={styles.removeModel}
                        size="xs"
                        variant="ghost"
                        iconOnly
                        aria-label={m.desktop_settings_delegation_model_remove({
                            role: label,
                            model: [model.model, model.effort && levelLabel(model.effort)].filter(Boolean).join(', '),
                        })}
                        isDisabled={disabled}
                        onPress={() => update(selected.filter(choice => !sameModel(choice, model)))}
                    >
                        <Close aria-hidden="true" />
                    </Button>
                </div>
            ))}
            <ModelPicker
                label={label}
                triggerText={m.desktop_settings_delegation_add_model()}
                choice={draft ?? { engine: providers[0]?.id ?? '' }}
                providers={providers}
                direct
                disabled={disabled || providers.length === 0}
                onOpenChange={open => {
                    if (open) {
                        added.current = undefined;
                        setDraft(undefined);
                    }
                }}
                onPick={choice => {
                    setDraft(choice);
                    pick(choice, added.current, true);
                }}
            />
        </div>
    );
}

/** The deny list as it is saved: absent when nothing is denied, so an untouched role stays unrestricted. */
function denyOf({
    categories = [],
    tools = [],
    claude = [],
}: {
    categories?: DelegationToolCategory[];
    tools?: DelegationTool[];
    claude?: ClaudeNativeToolCategory[];
}): DelegationToolDeny | undefined {
    if (!categories.length && !tools.length && !claude.length) return undefined;
    return {
        ...(categories.length && { categories }),
        ...(tools.length && { tools }),
        ...(claude.length && { claude }),
    };
}

function RoleToolDeny({
    deny,
    onChange,
}: {
    deny: DelegationToolDeny | undefined;
    onChange: (deny: DelegationToolDeny | undefined) => void;
}) {
    const categories = deny?.categories ?? [];
    const tools = deny?.tools ?? [];
    const labels: Record<DelegationToolCategory, string> = {
        tasks: m.desktop_settings_delegation_allow_tasks(),
        threads: m.desktop_settings_delegation_allow_threads(),
        workflows: m.desktop_settings_delegation_allow_workflows(),
        automations: m.desktop_settings_delegation_allow_automations(),
        chats: m.desktop_settings_delegation_allow_chats(),
        coordination: m.desktop_settings_delegation_allow_coordination(),
        images: m.desktop_settings_delegation_allow_images(),
        browser: m.desktop_settings_delegation_allow_browser(),
        git: m.desktop_settings_delegation_allow_git(),
    };
    // Keep previously configured restrictions visible so they can be cleared.
    const visibleClowdyCategories = DELEGATION_TOOL_CATEGORIES.filter(
        category =>
            (category.id !== 'coordination' && category.id !== 'git') ||
            categories.includes(category.id) ||
            category.tools.some(tool => tools.includes(tool))
    );
    return (
        <Box gap="md" role="group" aria-label={m.desktop_settings_delegation_commands()}>
            <Box gap="xxs">
                <Text variant="heading-5">{m.desktop_settings_delegation_commands()}</Text>
                <Text variant="sm" color="secondary">
                    {m.desktop_settings_delegation_commands_desc()}
                </Text>
            </Box>
            <Box gap="sm">
                {visibleClowdyCategories.map(category => {
                    const whole = categories.includes(category.id);
                    const some = !whole && category.tools.some(tool => tools.includes(tool));
                    return (
                        <Box key={category.id} gap="xs">
                            <Switch
                                size="sm"
                                isSelected={!whole && !some}
                                onChange={allowed =>
                                    onChange(
                                        denyOf({
                                            ...deny,
                                            categories: allowed
                                                ? categories.filter(item => item !== category.id)
                                                : [...categories.filter(item => item !== category.id), category.id],
                                            // An explicit category choice replaces legacy individual denials.
                                            tools: tools.filter(
                                                tool => !(category.tools as readonly string[]).includes(tool)
                                            ),
                                        })
                                    )
                                }
                            >
                                <Text variant="sm">{labels[category.id]}</Text>
                            </Switch>
                            {some && (
                                <Text variant="xs" color="secondary" className={styles.partialNote}>
                                    {m.desktop_settings_delegation_commands_partial()}
                                </Text>
                            )}
                        </Box>
                    );
                })}
            </Box>
        </Box>
    );
}

type ContextPart = 'skillCatalog' | 'mcpServers';

const CONTEXT_PARTS: readonly {
    id: ContextPart;
    label: () => string;
    legacyNotice: (input: { agents: string }) => string;
}[] = [
    {
        id: 'skillCatalog',
        label: m.desktop_settings_delegation_include_skills,
        legacyNotice: m.desktop_settings_delegation_legacy_skills,
    },
    {
        id: 'mcpServers',
        label: m.desktop_settings_delegation_load_mcp,
        legacyNotice: m.desktop_settings_delegation_legacy_mcp,
    },
];

const names = (agents: readonly AgentInfo[]) =>
    formatList(
        agents.map(agent => agent.name),
        { type: 'conjunction' }
    );

/**
 * The role with one part of its context chosen for every agent: the policy leaves it out or keeps it, and the choices older versions saved for that part
 * by agent are cleared, since the switch now decides it. The other part keeps what was saved.
 */
function withContextPart(
    role: DelegationRoleProfile,
    part: ContextPart,
    included: boolean
): Pick<DelegationRoleProfile, 'context' | 'contextPolicy'> {
    const { [part]: _policy, ...policy } = role.contextPolicy ?? {};
    const nextPolicy = { ...policy, ...(!included && { [part]: false }) };
    const context = Object.entries(role.context ?? {}).flatMap(([agent, choice]) => {
        const { [part]: _legacy, ...rest } = choice;
        return Object.keys(rest).length ? [[agent, rest] as const] : [];
    });
    return {
        ...(context.length && { context: Object.fromEntries(context) }),
        ...(Object.keys(nextPolicy).length && { contextPolicy: nextPolicy }),
    };
}

function RoleContext({
    role,
    agents,
    onChange,
}: {
    role: DelegationRoleProfile;
    agents: readonly AgentInfo[];
    onChange: (context: Pick<DelegationRoleProfile, 'context' | 'contextPolicy'>) => void;
}) {
    return (
        <Box gap="md" role="group" aria-label={m.desktop_settings_delegation_context()}>
            <Box gap="xxs">
                <Text variant="heading-5">{m.desktop_settings_delegation_context()}</Text>
                <Text variant="sm" color="secondary">
                    {m.desktop_settings_delegation_context_desc()}
                </Text>
            </Box>
            {CONTEXT_PARTS.map(part => {
                const supported = agents.filter(agent => agent.roleContext?.[part.id]);
                // Choices saved per agent by an older version still apply until this switch is used.
                const legacy = Object.entries(role.context ?? {})
                    .filter(([, choice]) => choice[part.id] !== undefined)
                    .map(([id]) => agents.find(agent => agent.id === id) ?? ({ id, name: id } as AgentInfo));
                const notes = part.id === 'mcpServers' ? supported.filter(agent => agent.roleContext?.note) : [];
                return (
                    <Box key={part.id} gap="xs">
                        <Switch
                            size="sm"
                            isSelected={role.contextPolicy?.[part.id] !== false && !legacy.length}
                            onChange={included => onChange(withContextPart(role, part.id, included))}
                        >
                            <Text variant="sm">{part.label()}</Text>
                        </Switch>
                        <Box gap="xxs" className={styles.partialNote}>
                            <Text variant="xs" color="secondary">
                                {supported.length
                                    ? m.desktop_settings_delegation_supported_agents({ agents: names(supported) })
                                    : m.desktop_settings_delegation_unsupported_context()}
                            </Text>
                            {part.id === 'mcpServers' && (
                                <Text variant="xs" color="secondary">
                                    {m.desktop_settings_delegation_keep_clowdy()}
                                </Text>
                            )}
                            {notes.map(agent => (
                                <Text key={agent.id} variant="xs" color="secondary">
                                    {agent.roleContext?.note}
                                </Text>
                            ))}
                            {role.contextPolicy?.[part.id] !== false && legacy.length > 0 && (
                                <Text variant="xs" color="secondary">
                                    {part.legacyNotice({ agents: names(legacy) })}
                                </Text>
                            )}
                        </Box>
                    </Box>
                );
            })}
        </Box>
    );
}

export const DelegationPage = observer(function DelegationPage() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const { status, agents } = useAgents();
    const models = useModelChoice({ chat: undefined, made: undefined, run: undefined });
    const [settings, setSettings] = useState<DelegationSettings>();
    const [editing, setEditing] = useState<DelegationRoleProfile>();
    const [modelsChanged, setModelsChanged] = useState(false);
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

    useEffect(() => {
        if (!settings) return;
        const engines = new Set(
            delegationProfiles(settings).flatMap(profile => profile.models?.map(model => model.engine) ?? [])
        );
        for (const provider of models.providers) {
            if (engines.has(provider.id)) void provider.list.load();
        }
    }, [settings, models.providers]);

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
                description={devicePreferences.isShared ? m.desktop_settings_window_section_description() : undefined}
                searchId="delegation.roles"
            >
                <SettingsLayout.Card divided>
                    {delegationProfiles(settings ?? {}).map(profile => {
                        const role = profile.id;
                        const messages = delegationRoleMessages(profile);
                        const label = i18nDaemon(profile.label, messages.labelMessage);
                        const configureLabel = m.desktop_settings_delegation_configure_role({ role: label });

                        return (
                            <SettingsLayout.Row
                                key={role}
                                title={label}
                                description={i18nDaemon(profile.description, messages.descriptionMessage)}
                            >
                                <Text variant="xs" color="secondary" className={styles.roleSummary} wrap="anywhere">
                                    {roleModelSummary(profile, models.providers)}
                                </Text>
                                <Button
                                    size="sm"
                                    variant="filling"
                                    iconOnly
                                    aria-label={configureLabel}
                                    tooltip={configureLabel}
                                    isDisabled={!settings}
                                    onPress={() => {
                                        setModelsChanged(false);
                                        setEditing(profile);
                                    }}
                                >
                                    <Sliders aria-hidden="true" />
                                </Button>
                            </SettingsLayout.Row>
                        );
                    })}
                </SettingsLayout.Card>
                <SettingsLayout.ListActions>
                    <Button
                        size="sm"
                        isDisabled={!settings}
                        onPress={() => {
                            setModelsChanged(false);
                            setEditing({ id: `role-${crypto.randomUUID()}`, label: '', description: '' });
                        }}
                    >
                        <Plus aria-hidden="true" />
                        {m.desktop_settings_delegation_add_custom()}
                    </Button>
                    {!!settings?.removedBuiltinRoles?.length && (
                        <Button
                            className={styles.restoreRoles}
                            size="sm"
                            onPress={() => save(previous => ({ ...previous, removedBuiltinRoles: [] }))}
                        >
                            {m.desktop_settings_delegation_restore()}
                        </Button>
                    )}
                </SettingsLayout.ListActions>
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
            <Dialog
                name="delegation-role"
                class={styles.roleWindow}
                width={520}
                isOpen={editing !== undefined}
                onOpenChange={open => {
                    if (!open) setEditing(undefined);
                }}
                closeButton
                closeOnEscape
                clickOut
            >
                {editing && (
                    <DialogLayout
                        className={styles.roleEditor}
                        title={
                            delegationProfiles(settings ?? {}).some(profile => profile.id === editing.id)
                                ? m.desktop_settings_delegation_edit_role()
                                : m.desktop_settings_delegation_add_role()
                        }
                        actions={
                            <>
                                {editing.id !== 'default' &&
                                    delegationProfiles(settings ?? {}).some(role => role.id === editing.id) && (
                                        <Button
                                            className={styles.removeRole}
                                            color="danger"
                                            variant="ghost"
                                            onPress={() =>
                                                openConfirmModal({
                                                    title: m.desktop_settings_delegation_remove_role(),
                                                    message: m.desktop_settings_delegation_remove_role_message(),
                                                    confirmLabel: m.common_remove(),
                                                    destructive: true,
                                                    initialFocus: 'cancel',
                                                    onConfirm: () => {
                                                        save(previous => removeDelegationRole(previous, editing.id));
                                                        setEditing(undefined);
                                                    },
                                                })
                                            }
                                        >
                                            {m.common_remove()}
                                        </Button>
                                    )}
                                <Button
                                    color="contrast"
                                    isDisabled={!editing.label.trim()}
                                    onPress={() => {
                                        const legacy = isLegacyDelegationRole(editing.id) ? editing.id : undefined;
                                        const { models: pool, ...fields } = editing;
                                        const savedFields = {
                                            ...fields,
                                            ...(!legacy && modelsChanged && { models: pool ?? [] }),
                                        };
                                        save(previous => {
                                            const existing = previous.profiles?.find(item => item.id === fields.id);
                                            return {
                                                ...previous,
                                                ...(legacy && modelsChanged && { [legacy]: pool ?? [] }),
                                                profiles: existing
                                                    ? previous.profiles?.map(item => {
                                                          if (item.id !== fields.id) return item;
                                                          const {
                                                              deny: _deny,
                                                              context: _context,
                                                              contextPolicy: _policy,
                                                              ...kept
                                                          } = item;
                                                          return {
                                                              ...kept,
                                                              ...savedFields,
                                                              label: fields.label.trim(),
                                                          };
                                                      })
                                                    : [
                                                          ...(previous.profiles ?? []),
                                                          { ...savedFields, label: fields.label.trim() },
                                                      ],
                                            };
                                        });
                                        setEditing(undefined);
                                    }}
                                >
                                    {m.desktop_settings_delegation_save_role()}
                                </Button>
                            </>
                        }
                    >
                        <FormField layout="vertical">
                            <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                            <Input
                                type="text"
                                aria-label={m.desktop_settings_delegation_role_name()}
                                placeholder={m.desktop_settings_delegation_role_name_example()}
                                value={editing.label}
                                onChange={label => setEditing({ ...editing, label })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>{m.desktop_settings_delegation_role_when()}</FormField.Label>
                            <FormField.Description>
                                {m.desktop_settings_delegation_role_when_desc()}
                            </FormField.Description>
                            <Textarea
                                aria-label={m.desktop_settings_delegation_role_desc()}
                                placeholder={m.desktop_settings_delegation_role_desc_example()}
                                value={editing.description}
                                rows={3}
                                onChange={description => setEditing({ ...editing, description })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>
                                {m.desktop_settings_delegation_role_instructions_heading()}
                            </FormField.Label>
                            <FormField.Description>
                                {m.desktop_settings_delegation_role_instructions_desc()}
                            </FormField.Description>
                            <Textarea
                                aria-label={m.desktop_settings_delegation_role_instructions()}
                                placeholder={m.desktop_settings_delegation_role_instructions_example()}
                                value={editing.instructions ?? ''}
                                rows={5}
                                onChange={instructions => setEditing({ ...editing, instructions })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>{m.desktop_settings_delegation_pool()}</FormField.Label>
                            <FormField.Description>
                                {editing.id === 'default'
                                    ? m.desktop_settings_delegation_pool_parent()
                                    : m.desktop_settings_delegation_pool_default()}{' '}
                                {m.desktop_settings_delegation_pool_usage()}
                            </FormField.Description>
                            <RoleModels
                                key={editing.id}
                                label={editing.label}
                                selected={editing.models ?? []}
                                providers={models.providers}
                                disabled={!settings}
                                update={pool => {
                                    setModelsChanged(true);
                                    setEditing({ ...editing, models: pool });
                                }}
                            />
                            {status === 'ready' &&
                                editing.models?.some(
                                    model => !models.providers.some(provider => provider.id === model.engine)
                                ) && (
                                    <Text variant="xs" color="secondary">
                                        {m.desktop_settings_delegation_provider_unavailable()}
                                    </Text>
                                )}
                        </FormField>
                        <RoleToolDeny
                            deny={editing.deny}
                            onChange={deny => {
                                const { deny: _previous, ...rest } = editing;
                                setEditing({ ...rest, ...(deny && { deny }) });
                            }}
                        />
                        <RoleContext
                            role={editing}
                            agents={agents}
                            onChange={context => {
                                const { context: _context, contextPolicy: _policy, ...rest } = editing;
                                setEditing({ ...rest, ...context });
                            }}
                        />
                    </DialogLayout>
                )}
            </Dialog>
        </SettingsLayout.Page>
    );
});
