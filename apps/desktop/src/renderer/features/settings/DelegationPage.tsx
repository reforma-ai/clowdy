import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import { Split } from '@clowdy/icons/12';
import { Close, Undo } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useAgents, useRootStore } from '../../stores';
import { ModelPicker, type PickerProvider } from '../chats/ModelPicker';
import { useModelChoice } from '../chats/useModelChoice';
import styles from './DelegationPage.module.css';
import { SharedAgentSwitch } from './SharedAgentSwitch';

import type { DelegationSettings, RootSnapshot } from '@clowdy/protocol';
import type { ModelChoice } from '../chats/modelSelection';

const ROLES = ['default', 'research', 'code', 'review'] as const;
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
const LABELS = { default: 'Default', research: 'Research', code: 'Code', review: 'Review' };
const DESCRIPTIONS = {
    default: 'Threads without a role and roles that inherit Default',
    research: 'Investigate questions, explore code and gather information',
    code: 'Implement changes and fix issues',
    review: 'Review changes and check results',
};

type Role = (typeof ROLES)[number];
type RoleModel = NonNullable<DelegationSettings['default']>[number];
const sameModel = (a: ModelChoice, b: ModelChoice) =>
    a.engine === b.engine && a.model === b.model && a.effort === b.effort;

function RoleModels({
    role,
    selected,
    providers,
    disabled,
    update,
}: {
    role: Role;
    selected: RoleModel[];
    providers: readonly PickerProvider[];
    disabled: boolean;
    update: (change: (pool: RoleModel[]) => RoleModel[]) => void;
}) {
    // Keep the add picker anchored to its button while the new model's effort is being adjusted.
    const [draft, setDraft] = useState<ModelChoice>();
    const added = useRef<RoleModel | undefined>(undefined);
    const label = LABELS[role];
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
            {!selected.length && (
                <Text color="secondary" variant="sm" className={styles.poolNote}>
                    <Undo aria-hidden="true" />
                    {role === 'default' ? 'Inherited from parent' : 'Inherited from default'}
                </Text>
            )}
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
            {selected.length > 1 && (
                <div className={styles.automaticNote}>
                    <Tooltip
                        content="A model is chosen at random for each new thread. Models near their usage limit are chosen less often, and models at the stop threshold are excluded."
                        nonInteractiveTrigger
                    >
                        <span
                            className={styles.poolNote}
                            // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to open the explanatory tooltip.
                            tabIndex={0}
                        >
                            <Split aria-hidden="true" />
                            <Text variant="xs" color="secondary">
                                Automatic selection
                            </Text>
                        </span>
                    </Tooltip>
                </div>
            )}
        </div>
    );
}

export const DelegationPage = observer(function DelegationPage() {
    const root = useRootStore();
    const { status } = useAgents();
    const models = useModelChoice({ chat: undefined, made: undefined, run: undefined });
    const [settings, setSettings] = useState<DelegationSettings>();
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
                    {ROLES.map(role => {
                        const selected = settings?.[role] ?? [];
                        return (
                            <SettingsLayout.Row
                                key={role}
                                title={LABELS[role]}
                                description={DESCRIPTIONS[role]}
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
                                <RoleModels
                                    role={role}
                                    selected={selected}
                                    providers={models.providers}
                                    disabled={!settings}
                                    update={change =>
                                        save(previous => {
                                            const pool = previous[role] ?? [];
                                            const next = change(pool);
                                            return next === pool ? previous : { ...previous, [role]: next };
                                        })
                                    }
                                />
                            </SettingsLayout.Row>
                        );
                    })}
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
        </SettingsLayout.Page>
    );
});
