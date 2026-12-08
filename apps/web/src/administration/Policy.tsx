import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { ARCHIVE_RETENTION_DAYS, backendSettingsSchema, branchPrefixProblem } from '@clowdy/protocol';
import { useEffect, useRef, useState } from 'react';

import { AuthError, auth, type Session } from '../auth';
import styles from './Administration.module.css';

import type { BackendResolvedSettings, BackendSettings, BackendSettingsDocument } from '@clowdy/protocol';

export function Policy({
    teamId,
    spaceId,
    personal = false,
    archived = false,
    admin,
    session,
    unavailable,
}: {
    teamId?: string;
    spaceId?: string;
    personal?: boolean;
    archived?: boolean;
    admin: boolean;
    session: Session;
    unavailable: () => void;
}) {
    const endpoint = personal ? 'preferences' : spaceId ? 'space-settings' : 'policy';
    const query = personal
        ? ''
        : spaceId
          ? `?spaceId=${encodeURIComponent(spaceId)}`
          : `?teamId=${encodeURIComponent(teamId ?? '')}`;
    const [effective, setEffective] = useState<BackendResolvedSettings>();
    const [document, setDocument] = useState<BackendSettingsDocument>();
    const [values, setValues] = useState<BackendSettings>({});
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [confirmation, setConfirmation] = useState(false);
    const [saved, setSaved] = useState(false);
    const epoch = useRef(0);
    const lock = useRef(false);
    useEffect(() => {
        const generation = ++epoch.current;
        void auth<BackendSettingsDocument | BackendResolvedSettings>(`${endpoint}${query}`)
            .then(result => {
                if (generation === epoch.current) {
                    if ('space' in result) {
                        setEffective(result);
                        setDocument(result.space);
                        setValues(result.space.values);
                    } else {
                        setDocument(result);
                        setValues(result.values);
                    }
                }
            })
            .catch(() => {
                if (generation === epoch.current) setError('Couldn’t load these settings');
            });
        return () => {
            ++epoch.current;
        };
    }, [endpoint, query]);
    function change<K extends keyof BackendSettings>(key: K, value: BackendSettings[K]) {
        setSaved(false);
        setConfirmation(false);
        setValues(current => {
            const next = { ...current };
            if (value === undefined) delete next[key];
            else next[key] = value;
            return next;
        });
    }
    async function save() {
        if (!document || lock.current || !admin || archived || !backendSettingsSchema.safeParse(values).success) return;
        if (
            values.archiveRetention !== document.values.archiveRetention &&
            values.archiveRetention !== 'never' &&
            !confirmation
        ) {
            setConfirmation(true);
            return;
        }
        const generation = epoch.current;
        lock.current = true;
        setPending(true);
        setError('');
        try {
            const result = await auth<BackendSettingsDocument>(
                endpoint,
                { ...(personal ? {} : spaceId ? { spaceId } : { teamId }), values, revision: document.revision },
                session.csrf
            );
            const resolved = spaceId ? await auth<BackendResolvedSettings>(`${endpoint}${query}`) : undefined;
            if (generation === epoch.current) {
                if (resolved) setEffective(resolved);
                setDocument(result);
                setValues(result.values);
                setSaved(true);
                setConfirmation(false);
            }
        } catch (cause) {
            if (generation === epoch.current) {
                setDocument(undefined);
                setValues({});
                setError(
                    cause instanceof AuthError && cause.status === 409
                        ? 'These settings changed in another session. Refresh before editing.'
                        : 'Couldn’t save these settings. Refresh to check your access.'
                );
            }
        } finally {
            lock.current = false;
            if (generation === epoch.current) setPending(false);
        }
    }
    const disabled = !admin || archived || pending;
    const delegation = values.delegation;
    if (error)
        return (
            <div className={styles.state}>
                <Text role="alert" color="danger">
                    {error}
                </Text>
                <div>
                    <Button variant="bordered" size="sm" onPress={unavailable}>
                        Refresh access
                    </Button>
                </div>
            </div>
        );
    if (!document)
        return (
            <Text role="status" color="secondary">
                Loading settings…
            </Text>
        );
    // Nothing lies under personal preferences: unset there means the default.
    const unset = personal ? 'Default' : 'Inherited';
    const scope = personal
        ? 'Used wherever your Organization and Spaces set nothing'
        : spaceId
          ? 'Used by everyone in this Space wherever the Organization sets nothing'
          : 'Used in every Space of this Organization, ahead of Space and personal preferences';
    return (
        <SettingsLayout.Page>
            {effective && (
                <SettingsLayout.Section
                    title="In effect"
                    description="What this Space uses now, and which setting it comes from"
                >
                    <SettingsLayout.Card divided>
                        {(Object.keys(settingNames) as (keyof BackendSettings)[])
                            .filter(key => key in effective.values)
                            .map(key => (
                                <SettingsLayout.Row
                                    key={key}
                                    title={settingNames[key]}
                                    description={SOURCES[effective.sources[key] ?? 'default'] ?? 'Default'}
                                >
                                    <Text variant="sm">{settingValue(key, effective.values[key])}</Text>
                                </SettingsLayout.Row>
                            ))}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            <SettingsLayout.Section
                title={personal ? 'Your preferences' : spaceId ? 'Space preferences' : 'Organization policy'}
                description={
                    archived
                        ? 'Restore this Space to change its preferences'
                        : admin
                          ? scope
                          : `${scope}. Only Organization administrators can change them.`
                }
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title="Branch prefix"
                        description={
                            branchPrefixProblem(values.branchPrefix ?? '') ??
                            (personal
                                ? 'Default: clowdy'
                                : spaceId
                                  ? 'Inherited: each person’s preference'
                                  : 'Inherited: the Space or each person’s preference')
                        }
                        controlWidth="14rem"
                    >
                        <Input
                            type="text"
                            value={values.branchPrefix ?? ''}
                            placeholder={unset}
                            maxLength={500}
                            isDisabled={disabled}
                            onChange={value => change('branchPrefix', value || undefined)}
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row title="Clowdy attribution" description="Default: On" controlWidth="14rem">
                        <Choice
                            unset={unset}
                            disabled={disabled}
                            selected={
                                values.pullRequestAttribution === undefined
                                    ? 'default'
                                    : String(values.pullRequestAttribution)
                            }
                            items={[
                                { id: 'true', name: 'On' },
                                { id: 'false', name: 'Off' },
                            ]}
                            change={key =>
                                change('pullRequestAttribution', key === 'default' ? undefined : key === 'true')
                            }
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title="Delete archived chats"
                        description="Default: 30 days"
                        controlWidth="14rem"
                    >
                        <Choice
                            unset={unset}
                            disabled={disabled}
                            selected={String(values.archiveRetention ?? 'default')}
                            items={[
                                { id: 'never', name: 'Never' },
                                ...ARCHIVE_RETENTION_DAYS.map(days => ({
                                    id: String(days),
                                    name: `${days} days`,
                                })),
                            ]}
                            change={key =>
                                change(
                                    'archiveRetention',
                                    key === 'default'
                                        ? undefined
                                        : key === 'never'
                                          ? 'never'
                                          : ARCHIVE_RETENTION_DAYS.find(days => String(days) === key)
                                )
                            }
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title="Delegation"
                        description={`Default: ${delegationValue({})}`}
                        controlWidth="14rem"
                    >
                        <Choice
                            unset={unset}
                            disabled={disabled}
                            selected={delegation ? 'override' : 'default'}
                            items={[{ id: 'override', name: 'Override' }]}
                            change={key => change('delegation', key === 'default' ? undefined : {})}
                        />
                    </SettingsLayout.Row>
                    {delegation && (
                        <>
                            <SettingsLayout.Row title="Clowdy workflows">
                                <Switch
                                    isDisabled={disabled}
                                    isSelected={delegation.clowdyWorkflows !== false}
                                    onChange={value => change('delegation', { ...delegation, clowdyWorkflows: value })}
                                />
                            </SettingsLayout.Row>
                            <SettingsLayout.Row title="Reduce usage at" controlWidth="14rem">
                                <Input
                                    type="number"
                                    suffix="%"
                                    value={delegation.reduceUsageAt ?? 80}
                                    minValue={0}
                                    maxValue={(delegation.stopUsageAt ?? 100) - 1}
                                    isDisabled={disabled}
                                    onChange={value => change('delegation', { ...delegation, reduceUsageAt: value })}
                                />
                            </SettingsLayout.Row>
                            <SettingsLayout.Row title="Stop usage at" controlWidth="14rem">
                                <Input
                                    type="number"
                                    suffix="%"
                                    value={delegation.stopUsageAt ?? 100}
                                    minValue={(delegation.reduceUsageAt ?? 80) + 1}
                                    maxValue={100}
                                    isDisabled={disabled}
                                    onChange={value => change('delegation', { ...delegation, stopUsageAt: value })}
                                />
                            </SettingsLayout.Row>
                        </>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {admin && !archived && (
                <div className={styles.state}>
                    {confirmation && (
                        <Text role="alert" color="danger">
                            Archived chats and their files may be permanently deleted in affected Spaces. Worktrees and
                            branches stay.
                        </Text>
                    )}
                    <div className={styles.actions}>
                        <Button
                            color={confirmation ? 'danger' : 'primary'}
                            isPending={pending}
                            isDisabled={pending || !backendSettingsSchema.safeParse(values).success}
                            onPress={() => void save()}
                        >
                            {confirmation ? 'Confirm retention and save' : 'Save settings'}
                        </Button>
                        {confirmation && <Button onPress={() => setConfirmation(false)}>Cancel</Button>}
                    </div>
                    {saved && (
                        <Text role="status" color="secondary">
                            Settings saved
                        </Text>
                    )}
                </div>
            )}
        </SettingsLayout.Page>
    );
}
function Choice({
    unset,
    selected,
    disabled,
    items,
    change,
}: {
    /** The name of the choice that sets nothing here. */
    unset: string;
    selected: string;
    disabled: boolean;
    items: { id: string; name: string }[];
    change: (key: string) => void;
}) {
    return (
        <Select
            selectedKey={selected}
            isDisabled={disabled}
            onSelectionChange={(key: unknown) => change(String(key))}
            items={[{ id: 'default', name: unset }, ...items]}
        >
            {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
        </Select>
    );
}

const SOURCES: Record<string, string> = {
    team: 'Organization policy',
    space: 'Space preference',
    user: 'Your preference',
    default: 'Default',
};
const settingNames = {
    branchPrefix: 'Branch prefix',
    pullRequestAttribution: 'Clowdy attribution',
    archiveRetention: 'Delete archived chats',
    delegation: 'Delegation',
};
function settingValue(key: keyof BackendSettings, value: BackendSettings[keyof BackendSettings]) {
    if (key === 'pullRequestAttribution') return value ? 'On' : 'Off';
    if (key === 'archiveRetention') return value === 'never' ? 'Never' : `${value} days`;
    if (typeof value === 'object') return delegationValue(value);
    return String(value ?? 'Default');
}
/** Delegation in a line, in the words the desktop uses for it too: `Workflows on, reduce at 80%, stop at 100%`. */
function delegationValue(value: NonNullable<BackendSettings['delegation']>) {
    return `Workflows ${value.clowdyWorkflows === false ? 'off' : 'on'}, reduce at ${value.reduceUsageAt ?? 80}%, stop at ${value.stopUsageAt ?? 100}%`;
}
