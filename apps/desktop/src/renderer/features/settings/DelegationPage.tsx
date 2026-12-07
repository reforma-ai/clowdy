import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import { Close, Lock, Split, Undo } from '@clowdy/icons/12';
import {
    BUILTIN_DELEGATION_ROLES,
    CLAUDE_NATIVE_TOOL_CATEGORIES,
    DELEGATION_TOOL_CATEGORIES,
    delegationProfiles,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useAgents, useRootStore } from '../../stores';
import { ModelPicker, type PickerProvider } from '../chats/ModelPicker';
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

function RoleModels({
    role,
    label,
    selected,
    providers,
    disabled,
    update,
}: {
    role: string;
    label: string;
    selected: RoleModel[];
    providers: readonly PickerProvider[];
    disabled: boolean;
    update: (change: (pool: RoleModel[]) => RoleModel[]) => void;
}) {
    // Keep the add picker anchored to its button while the new model's effort is being adjusted.
    const [draft, setDraft] = useState<ModelChoice>();
    const added = useRef<RoleModel | undefined>(undefined);
    const automatic = selected.length > 1;
    const ModeIcon = automatic ? Split : selected.length ? Lock : Undo;
    const modeLabel = automatic
        ? 'Automatic selection'
        : selected.length
          ? 'Selected model'
          : role === 'default'
            ? 'Inherited from parent'
            : 'Inherited from default';
    function pick(choice: ModelChoice, previous?: RoleModel, adding = false) {
        if (!choice.model) return;
        const next: RoleModel = { kind: 'model', ...choice, model: choice.model };
        update(pool => {
            const index = previous ? pool.findIndex(model => sameModel(model, previous)) : -1;
            if (pool.some((model, i) => i !== index && sameModel(model, next))) {
                toast.info({ message: 'This model and effort are already in the pool' });
                return pool;
            }
            if (index < 0) {
                if (!adding) return pool;
                added.current = next;
                return [...pool, next];
            }
            if (adding) added.current = next;
            return pool.map((model, i) => (i === index ? next : model));
        });
    }
    return (
        <div className={styles.modelPool}>
            <div className={styles.modeHeader}>
                <Tooltip
                    content={
                        automatic
                            ? 'A model is chosen at random for each new thread. Models near their usage limit are chosen less often, and models at the stop threshold are excluded.'
                            : undefined
                    }
                    isDisabled={!automatic}
                    nonInteractiveTrigger
                >
                    <span className={styles.poolNote} tabIndex={automatic ? 0 : undefined}>
                        <ModeIcon aria-hidden="true" />
                        <Text variant="xs" color="secondary">
                            {modeLabel}
                        </Text>
                    </span>
                </Tooltip>
            </div>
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
                        onPress={() => update(pool => pool.filter(choice => !sameModel(choice, model)))}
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
    return (
        <Box gap="sm">
            <Text variant="sm">Clowdy tools this role cannot use</Text>
            <Text variant="xs" color="secondary">
                Applies to threads and workflow workers of this role and to everything they start, on every agent
            </Text>
            {DELEGATION_TOOL_CATEGORIES.map(category => {
                const whole = categories.includes(category.id);
                const some = !whole && category.tools.some(tool => tools.includes(tool));
                return (
                    <Box key={category.id} gap="xs">
                        <Checkbox
                            size="sm"
                            isSelected={whole}
                            isIndeterminate={some}
                            onChange={on =>
                                onChange(
                                    denyOf({
                                        ...deny,
                                        categories: on
                                            ? [...categories, category.id]
                                            : categories.filter(item => item !== category.id),
                                        // A whole category replaces its single tools.
                                        tools: tools.filter(
                                            tool => !(category.tools as readonly string[]).includes(tool)
                                        ),
                                    })
                                )
                            }
                        >
                            {category.label}
                        </Checkbox>
                        <div className={styles.denyTools}>
                            {category.tools.map(tool => (
                                <Checkbox
                                    key={tool}
                                    size="sm"
                                    isSelected={whole || tools.includes(tool)}
                                    isDisabled={whole}
                                    onChange={on =>
                                        onChange(
                                            denyOf({
                                                ...deny,
                                                tools: on ? [...tools, tool] : tools.filter(item => item !== tool),
                                            })
                                        )
                                    }
                                >
                                    <code>{tool}</code>
                                </Checkbox>
                            ))}
                        </div>
                    </Box>
                );
            })}
            <Text variant="sm">Claude Code tools this role cannot use</Text>
            <Text variant="xs" color="secondary">
                Removed from threads and workflow workers of this role that run on Claude Code, and from everything they
                start there. Codex and other agents have no such setting, so their own tools stay available. This is not
                a sandbox: a shell that is left on can still change files and reach the network. Turning off the shell
                also turns off the clowdy command, which Claude Code uses for tasks and threads.
            </Text>
            {CLAUDE_NATIVE_TOOL_CATEGORIES.map(category => (
                <Box key={category.id} gap="xs">
                    <Checkbox
                        size="sm"
                        isSelected={claude.includes(category.id)}
                        onChange={on =>
                            onChange(
                                denyOf({
                                    ...deny,
                                    claude: on ? [...claude, category.id] : claude.filter(item => item !== category.id),
                                })
                            )
                        }
                    >
                        {category.label}
                    </Checkbox>
                    <Text variant="xs" color="secondary" className={styles.denyTools}>
                        {category.tools.join(', ')}
                    </Text>
                </Box>
            ))}
        </Box>
    );
}

export const DelegationPage = observer(function DelegationPage() {
    const root = useRootStore();
    const { status } = useAgents();
    const models = useModelChoice({ chat: undefined, made: undefined, run: undefined });
    const [settings, setSettings] = useState<DelegationSettings>();
    const [editing, setEditing] = useState<DelegationRoleProfile>();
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
            <SettingsLayout.Section title="Native subagents">
                <SettingsLayout.Card>
                    <SharedAgentSwitch
                        id="subagents"
                        title="Enable native subagents"
                        description="Allow supported agents to start subagents within a run"
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Thread limits">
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
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section title="Workflow limits">
                <SettingsLayout.Card>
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
            <SettingsLayout.Section title="Thread roles">
                <SettingsLayout.Card divided>
                    {delegationProfiles(settings ?? {}).map(profile => {
                        const role = profile.id;
                        const builtin = BUILTIN_DELEGATION_ROLES.find(item => item.id === role);
                        const selected = profile.models ?? [];
                        return (
                            <SettingsLayout.Row
                                key={role}
                                title={profile.label}
                                description={profile.description}
                                controlWidth="min(100%, max(15rem, 55%))"
                                footer={
                                    status === 'ready' &&
                                    selected.some(
                                        model => !models.providers.some(provider => provider.id === model.engine)
                                    )
                                        ? 'A selected provider is unavailable or switched off'
                                        : undefined
                                }
                            >
                                <Box gap="xs" align="end">
                                    <RoleModels
                                        role={role}
                                        label={profile.label}
                                        selected={selected}
                                        providers={models.providers}
                                        disabled={!settings}
                                        update={change =>
                                            save(previous => {
                                                const pool =
                                                    delegationProfiles(previous).find(item => item.id === role)
                                                        ?.models ?? [];
                                                const next = change(pool);
                                                if (next === pool) return previous;
                                                if (builtin) return { ...previous, [builtin.id]: next };
                                                return {
                                                    ...previous,
                                                    profiles: previous.profiles?.map(item =>
                                                        item.id === role ? { ...item, models: next } : item
                                                    ),
                                                };
                                            })
                                        }
                                    />
                                    <Box direction="row" gap="xs">
                                        <Button
                                            size="xs"
                                            variant="ghost"
                                            isDisabled={!settings}
                                            onPress={() => setEditing(profile)}
                                        >
                                            Edit {profile.label}
                                        </Button>
                                        {!builtin && (
                                            <ConfirmButton
                                                size="xs"
                                                onConfirm={() => {
                                                    setEditing(undefined);
                                                    save(previous => ({
                                                        ...previous,
                                                        profiles: previous.profiles?.filter(item => item.id !== role),
                                                    }));
                                                }}
                                            >
                                                Remove {profile.label}
                                            </ConfirmButton>
                                        )}
                                    </Box>
                                </Box>
                            </SettingsLayout.Row>
                        );
                    })}
                    <SettingsLayout.Row title="Custom roles">
                        <Button
                            size="sm"
                            isDisabled={!settings}
                            onPress={() =>
                                setEditing({ id: `role-${crypto.randomUUID()}`, label: '', description: '' })
                            }
                        >
                            Add role
                        </Button>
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
            <Dialog
                name="delegation-role"
                width={640}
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
                        title={
                            delegationProfiles(settings ?? {}).some(profile => profile.id === editing.id)
                                ? 'Edit role'
                                : 'Add role'
                        }
                        actions={
                            <>
                                <Button variant="bordered" onPress={() => setEditing(undefined)}>
                                    Cancel
                                </Button>
                                <Button
                                    color="primary"
                                    isDisabled={!editing.label.trim()}
                                    onPress={() => {
                                        const { models: _models, ...fields } = editing;
                                        save(previous => {
                                            const existing = previous.profiles?.find(item => item.id === fields.id);
                                            return {
                                                ...previous,
                                                profiles: existing
                                                    ? previous.profiles?.map(item => {
                                                          if (item.id !== fields.id) return item;
                                                          const { deny: _deny, ...kept } = item;
                                                          return { ...kept, ...fields, label: fields.label.trim() };
                                                      })
                                                    : [
                                                          ...(previous.profiles ?? []),
                                                          { ...fields, label: fields.label.trim() },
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
                                value={editing.label}
                                onChange={label => setEditing({ ...editing, label })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>When to choose this role</FormField.Label>
                            <Textarea
                                aria-label="Role description"
                                value={editing.description}
                                rows={3}
                                onChange={description => setEditing({ ...editing, description })}
                            />
                        </FormField>
                        <FormField layout="vertical">
                            <FormField.Label>Additional instructions for delegated agents</FormField.Label>
                            <Textarea
                                aria-label="Role instructions"
                                value={editing.instructions ?? ''}
                                rows={5}
                                onChange={instructions => setEditing({ ...editing, instructions })}
                            />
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
