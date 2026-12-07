import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import { Close } from '@clowdy/icons/12';
import { Plus, Sliders } from '@clowdy/icons/14';
import {
    CLAUDE_NATIVE_TOOL_CATEGORIES,
    DELEGATION_TOOL_CATEGORIES,
    delegationProfiles,
    isLegacyDelegationRole,
    removeDelegationRole,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useAgents, useRootStore } from '../../stores';
import { ModelPicker, type PickerProvider } from '../chats/ModelPicker';
import { legalEffort, levelLabel, modelRow } from '../chats/modelSelection';
import { useModelChoice } from '../chats/useModelChoice';
import styles from './DelegationPage.module.css';
import { SharedAgentSwitch } from './SharedAgentSwitch';

import type {
    ClaudeNativeToolCategory,
    DelegationRoleProfile,
    DelegationSettings,
    DelegationTool,
    DelegationToolCategory,
    DelegationToolDeny,
    RootSnapshot,
} from '@clowdy/protocol';
import type { ModelChoice } from '../chats/modelSelection';

const LIMITS = [
    {
        key: 'maxActiveThreads',
        title: 'Active threads',
        description: 'Threads at work that one chat can start at once',
    },
    {
        key: 'maxThreads',
        title: 'Total threads',
        description: 'Threads one chat can start, including finished threads',
    },
    { key: 'maxThreadDepth', title: 'Thread depth', description: 'Levels of nesting, including the original chat' },
] as const;
type RoleModel = NonNullable<DelegationSettings['default']>[number];
const sameModel = (a: ModelChoice, b: ModelChoice) =>
    a.engine === b.engine && a.model === b.model && a.effort === b.effort;

function roleModelSummary(profile: DelegationRoleProfile, providers: readonly PickerProvider[]): string {
    if (!profile.models?.length) return profile.id === 'default' ? 'Inherited from parent' : 'Inherited from default';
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
            toast.info({ message: 'This model and effort are already in the pool' });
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
                        label={`${label} selection`}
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
                        aria-label={`Remove ${label} model ${model.model}${model.effort ? `, ${model.effort}` : ''}`}
                        isDisabled={disabled}
                        onPress={() => update(selected.filter(choice => !sameModel(choice, model)))}
                    >
                        <Close aria-hidden="true" />
                    </Button>
                </div>
            ))}
            <ModelPicker
                label={label}
                triggerText="Add model"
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
    const claude = deny?.claude ?? [];
    const labels: Record<DelegationToolCategory, string> = {
        tasks: 'Allow tasks',
        threads: 'Allow threads',
        workflows: 'Allow workflows',
        chats: 'Allow other chats',
        coordination: 'Allow board and locks',
        browser: 'Allow browser and computer',
        git: 'Allow worktree and Git',
    };
    // Keep previously configured restrictions visible so they can be cleared.
    const visibleClowdyCategories = DELEGATION_TOOL_CATEGORIES.filter(
        category =>
            (category.id !== 'coordination' && category.id !== 'git') ||
            categories.includes(category.id) ||
            category.tools.some(tool => tools.includes(tool))
    );
    const visibleClaudeCategories = CLAUDE_NATIVE_TOOL_CATEGORIES.filter(
        category => category.id === 'subagents' || claude.includes(category.id)
    );
    return (
        <Box gap="xxl">
            <Box gap="md" role="group" aria-label="Clowdy commands">
                <Box gap="xxs">
                    <Text variant="heading-5">Clowdy commands</Text>
                    <Text variant="sm" color="secondary">
                        Applies to this role and its child agents across all providers. Does not restrict shell access.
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
                                        Some commands are blocked by existing settings. Toggle to allow or block the
                                        whole category.
                                    </Text>
                                )}
                            </Box>
                        );
                    })}
                </Box>
            </Box>
            <Box gap="md" role="group" aria-label="Claude Code tools">
                <Box gap="xxs">
                    <Text variant="heading-5">Claude Code tools</Text>
                    <Text variant="sm" color="secondary">
                        Claude Code only. This is not a sandbox.
                        {claude.includes('shell') && ' Disabling shell also disables Clowdy commands.'}
                    </Text>
                </Box>
                <Box gap="sm">
                    {visibleClaudeCategories.map(category => (
                        <Switch
                            key={category.id}
                            size="sm"
                            isSelected={!claude.includes(category.id)}
                            onChange={allowed =>
                                onChange(
                                    denyOf({
                                        ...deny,
                                        claude: allowed
                                            ? claude.filter(item => item !== category.id)
                                            : [...claude, category.id],
                                    })
                                )
                            }
                        >
                            <Text variant="sm">Enable {category.label.toLowerCase()}</Text>
                        </Switch>
                    ))}
                </Box>
            </Box>
        </Box>
    );
}

export const DelegationPage = observer(function DelegationPage() {
    const root = useRootStore();
    const { status } = useAgents();
    const models = useModelChoice({ chat: undefined, made: undefined, run: undefined });
    const [settings, setSettings] = useState<DelegationSettings>();
    const [editing, setEditing] = useState<DelegationRoleProfile>();
    const [modelsChanged, setModelsChanged] = useState(false);
    const [limits, setLimits] = useState<RootSnapshot['threadLimits']>();
    const [workflowLimit, setWorkflowLimit] = useState<number>();
    const [savingWorkflowLimit, setSavingWorkflowLimit] = useState(false);
    const savingWorkflowRef = useRef(false);
    const [savingLimits, setSavingLimits] = useState<Set<string>>(new Set());
    const savingLimitsRef = useRef(new Set<string>());
    const current = useRef<DelegationSettings | undefined>(undefined);
    const confirmed = useRef<DelegationSettings>({});
    const pending = useRef<Promise<void>>(Promise.resolve());

    useEffect(() => {
        let live = true;
        void root.transport
            .getRootSnapshot()
            .then(snapshot => {
                if (live) {
                    setLimits(snapshot.threadLimits);
                    setWorkflowLimit(snapshot.workflowMaxConcurrentAgents);
                    current.current = snapshot.delegation ?? {};
                    confirmed.current = current.current;
                    setSettings(current.current);
                }
            })
            .catch(error => {
                toast.error({ message: String(error) });
            });
        return () => {
            live = false;
        };
    }, [root]);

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
                const result = await root.command({ type: 'settings.setDelegation', settings: next });
                if (result.ok) {
                    confirmed.current = next;
                    return;
                }
                toast.error({ message: result.error.message });
                if (current.current === next) {
                    const snapshot = await root.transport.getRootSnapshot().catch(() => undefined);
                    if (current.current === next) {
                        current.current = snapshot?.delegation ?? confirmed.current;
                        confirmed.current = current.current;
                        setSettings(current.current);
                    }
                }
            })
            .catch(error => {
                toast.error({ message: String(error) });
            });
    }

    async function saveLimit(key: keyof NonNullable<RootSnapshot['threadLimits']>, value: number) {
        if (!Number.isSafeInteger(value) || value < 1 || savingLimitsRef.current.has(key)) return;
        savingLimitsRef.current.add(key);
        setSavingLimits(new Set(savingLimitsRef.current));
        const result = await root.command({ type: 'settings.setThreadLimit', key, value });
        if (result.ok) {
            setLimits(previous => previous && { ...previous, [key]: value });
        } else {
            toast.error({ message: result.error.message });
            const snapshot = await root.transport.getRootSnapshot().catch(() => undefined);
            if (snapshot?.threadLimits) {
                const confirmed = snapshot.threadLimits[key];
                setLimits(previous => previous && { ...previous, [key]: confirmed });
            }
        }
        savingLimitsRef.current.delete(key);
        setSavingLimits(new Set(savingLimitsRef.current));
    }

    async function saveWorkflowLimit(value: number) {
        if (!Number.isSafeInteger(value) || value < 1 || value > 64 || savingWorkflowRef.current) return;
        savingWorkflowRef.current = true;
        setSavingWorkflowLimit(true);
        try {
            const result = await root.command({ type: 'settings.setWorkflowConcurrency', value });
            if (result.ok) setWorkflowLimit(value);
            else {
                toast.error({ message: result.error.message });
                const snapshot = await root.transport.getRootSnapshot().catch(() => undefined);
                if (snapshot?.workflowMaxConcurrentAgents !== undefined)
                    setWorkflowLimit(snapshot.workflowMaxConcurrentAgents);
            }
        } finally {
            savingWorkflowRef.current = false;
            setSavingWorkflowLimit(false);
        }
    }

    return (
        <SettingsLayout.Page description="Choose agents and limits for delegation">
            <SettingsLayout.Section title="Thread roles">
                <SettingsLayout.Card divided>
                    {delegationProfiles(settings ?? {}).map(profile => {
                        const role = profile.id;

                        return (
                            <SettingsLayout.Row key={role} title={profile.label} description={profile.description}>
                                <Text variant="xs" color="secondary" className={styles.roleSummary} wrap="anywhere">
                                    {roleModelSummary(profile, models.providers)}
                                </Text>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    aria-label={`Configure ${profile.label}`}
                                    isDisabled={!settings}
                                    onPress={() => {
                                        setModelsChanged(false);
                                        setEditing(profile);
                                    }}
                                >
                                    <Sliders aria-hidden="true" />
                                    Configure
                                </Button>
                            </SettingsLayout.Row>
                        );
                    })}
                </SettingsLayout.Card>
                <Box direction="row" align="center" gap="sm">
                    <Button
                        size="sm"
                        isDisabled={!settings}
                        onPress={() => {
                            setModelsChanged(false);
                            setEditing({ id: `role-${crypto.randomUUID()}`, label: '', description: '' });
                        }}
                    >
                        <Plus aria-hidden="true" />
                        Add custom role
                    </Button>
                    {!!settings?.removedBuiltinRoles?.length && (
                        <Button
                            size="sm"
                            variant="ghost"
                            onPress={() => save(previous => ({ ...previous, removedBuiltinRoles: [] }))}
                        >
                            Restore default roles
                        </Button>
                    )}
                </Box>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Delegation limits">
                <SettingsLayout.Card divided>
                    {LIMITS.map(({ key, title, description }) => (
                        <SettingsLayout.Row
                            key={key}
                            title={title}
                            description={description}
                            footer={savingLimits.has(key) ? 'Saving…' : undefined}
                        >
                            <Input
                                type="number"
                                size="sm"
                                className={styles.limitInput}
                                minValue={1}
                                maxValue={Number.MAX_SAFE_INTEGER}
                                aria-label={title}
                                isDisabled={!limits || savingLimits.has(key)}
                                value={limits?.[key] ?? Number.NaN}
                                onChange={value => void saveLimit(key, value)}
                            />
                        </SettingsLayout.Row>
                    ))}
                    <SettingsLayout.Row
                        title="Concurrent workers"
                        description="Workers each new workflow can run at once"
                        footer={savingWorkflowLimit ? 'Saving…' : undefined}
                    >
                        <Input
                            type="number"
                            size="sm"
                            className={styles.limitInput}
                            minValue={1}
                            maxValue={64}
                            aria-label="Concurrent workers"
                            isDisabled={workflowLimit === undefined || savingWorkflowLimit}
                            value={workflowLimit ?? Number.NaN}
                            onChange={value => void saveWorkflowLimit(value)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Model usage">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title="Reduce usage at"
                        description="Choose models less often as their provider quota fills up"
                    >
                        <Input
                            type="number"
                            size="sm"
                            className={styles.limitInput}
                            minValue={0}
                            maxValue={(settings?.stopUsageAt ?? 100) - 1}
                            suffix="%"
                            aria-label="Reduce usage at"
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
                        title="Stop usage at"
                        description="Do not choose a model whose provider quota reaches this level"
                    >
                        <Input
                            type="number"
                            size="sm"
                            className={styles.limitInput}
                            minValue={(settings?.reduceUsageAt ?? 80) + 1}
                            maxValue={100}
                            suffix="%"
                            aria-label="Stop usage at"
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
            <SettingsLayout.Section title="Delegation">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Clowdy workflows"
                        description="Allow agents to start workflows coordinated by Clowdy"
                    >
                        <Switch
                            size="sm"
                            aria-label="Clowdy workflows"
                            isSelected={settings?.clowdyWorkflows !== false}
                            isDisabled={!settings}
                            onChange={enabled => save(previous => ({ ...previous, clowdyWorkflows: enabled }))}
                        />
                    </SettingsLayout.Row>
                    <SharedAgentSwitch
                        id="nativeWorkflows"
                        title="Native workflows"
                        description="Allow supported agents to start native workflows within a run"
                    />
                    <SharedAgentSwitch
                        id="subagents"
                        title="Native subagents"
                        description="Allow supported agents to start subagents within a run"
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
                                ? 'Edit role'
                                : 'Add role'
                        }
                        actions={
                            <>
                                {editing.id !== 'default' &&
                                    delegationProfiles(settings ?? {}).some(role => role.id === editing.id) && (
                                        <ConfirmButton
                                            className={styles.removeRole}
                                            color="danger"
                                            variant="ghost"
                                            onConfirm={() => {
                                                save(previous => removeDelegationRole(previous, editing.id));
                                                setEditing(undefined);
                                            }}
                                        >
                                            Remove
                                        </ConfirmButton>
                                    )}
                                <Button variant="bordered" onPress={() => setEditing(undefined)}>
                                    Cancel
                                </Button>
                                <Button
                                    color="primary"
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
                                                          const { deny: _deny, ...kept } = item;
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
                                    Save role
                                </Button>
                            </>
                        }
                    >
                        <FormField layout="vertical">
                            <FormField.Label>Name</FormField.Label>
                            <Input
                                type="text"
                                aria-label="Role name"
                                placeholder="e.g. Documentation"
                                value={editing.label}
                                onChange={label => setEditing({ ...editing, label })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>When to choose this role</FormField.Label>
                            <FormField.Description>
                                Keep this brief so the orchestrator knows when to assign this role
                            </FormField.Description>
                            <Textarea
                                aria-label="Role description"
                                placeholder="e.g. Write and update project documentation"
                                value={editing.description}
                                rows={3}
                                onChange={description => setEditing({ ...editing, description })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>Additional instructions for delegated agents</FormField.Label>
                            <FormField.Description>
                                Added to the delegated agent’s system prompt. Describe in detail how it should work.
                            </FormField.Description>
                            <Textarea
                                aria-label="Role instructions"
                                placeholder="e.g. Check the code before updating documentation. Keep examples concise and accurate."
                                value={editing.instructions ?? ''}
                                rows={5}
                                onChange={instructions => setEditing({ ...editing, instructions })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>Model pool</FormField.Label>
                            <FormField.Description>
                                {editing.id === 'default'
                                    ? 'Leave empty to inherit the parent agent’s model.'
                                    : 'Leave empty to inherit the Default role’s model pool.'}{' '}
                                With multiple models, selection adapts to provider usage limits.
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
                                        A selected provider is unavailable or switched off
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
                    </DialogLayout>
                )}
            </Dialog>
        </SettingsLayout.Page>
    );
});
