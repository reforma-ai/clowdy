import { Box } from '@clowdy/components/Box';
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
                if (generation === epoch.current) setError('Settings unavailable');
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
                        ? 'Policy changed in another session. Refresh before editing'
                        : 'Couldn’t save policy. Refresh to check your access'
                );
            }
        } finally {
            lock.current = false;
            if (generation === epoch.current) setPending(false);
        }
    }
    const disabled = !admin || archived || pending;
    const delegation = values.delegation;
    return (
        <Box gap="xl">
            {error && (
                <Box gap="md">
                    <Text role="alert">{error}</Text>
                    <Button onPress={unavailable}>Refresh access</Button>
                </Box>
            )}
            {!document && !error && <Text role="status">Loading policy…</Text>}
            {document && (
                <SettingsLayout.Page description="Organization policy takes precedence over Space and account preferences">
                    {archived && <Text>Restore this Space before changing its settings</Text>}
                    {effective && (
                        <Box gap="xs">
                            <Text variant="heading-5">Effective settings</Text>
                            {(Object.keys(effective.values) as (keyof BackendSettings)[]).map(key => (
                                <Text key={key} variant="sm">
                                    {settingNames[key]}: {settingValue(key, effective.values[key])} (
                                    {effective.sources[key] === 'team'
                                        ? 'Organization policy'
                                        : effective.sources[key] === 'space'
                                          ? 'Space override'
                                          : effective.sources[key] === 'user'
                                            ? 'Account preference'
                                            : 'Default'}
                                    )
                                </Text>
                            ))}
                        </Box>
                    )}
                    <SettingsLayout.Section
                        title={
                            personal
                                ? 'Personal backend preferences'
                                : spaceId
                                  ? 'Space overrides'
                                  : 'Organization policy'
                        }
                        description={
                            admin
                                ? 'Use Default to clear an override'
                                : 'Read only — Organization admins manage this policy'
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
                                          ? 'Default: account preference'
                                          : 'Default: Space or account preference')
                                }
                                controlWidth="14rem"
                            >
                                <Input
                                    type="text"
                                    value={values.branchPrefix ?? ''}
                                    placeholder="Default"
                                    maxLength={500}
                                    isDisabled={disabled}
                                    onChange={value => change('branchPrefix', value || undefined)}
                                />
                            </SettingsLayout.Row>
                            <SettingsLayout.Row
                                title="Pull request attribution"
                                description="Include Clowdy attribution on commits and pull requests"
                                controlWidth="14rem"
                            >
                                <Choice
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
                                description="Default: workflows on, reduce usage at 80%, stop at 100%"
                                controlWidth="14rem"
                            >
                                <Choice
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
                                            onChange={value =>
                                                change('delegation', { ...delegation, clowdyWorkflows: value })
                                            }
                                        />
                                    </SettingsLayout.Row>
                                    <SettingsLayout.Row title="Reduce model usage at" controlWidth="14rem">
                                        <Input
                                            type="number"
                                            suffix="%"
                                            value={delegation.reduceUsageAt ?? 80}
                                            minValue={0}
                                            maxValue={(delegation.stopUsageAt ?? 100) - 1}
                                            isDisabled={disabled}
                                            onChange={value =>
                                                change('delegation', { ...delegation, reduceUsageAt: value })
                                            }
                                        />
                                    </SettingsLayout.Row>
                                    <SettingsLayout.Row title="Stop model usage at" controlWidth="14rem">
                                        <Input
                                            type="number"
                                            suffix="%"
                                            value={delegation.stopUsageAt ?? 100}
                                            minValue={(delegation.reduceUsageAt ?? 80) + 1}
                                            maxValue={100}
                                            isDisabled={disabled}
                                            onChange={value =>
                                                change('delegation', { ...delegation, stopUsageAt: value })
                                            }
                                        />
                                    </SettingsLayout.Row>
                                </>
                            )}
                        </SettingsLayout.Card>
                    </SettingsLayout.Section>
                    {admin && !archived && (
                        <Box gap="md">
                            {confirmation && (
                                <Text role="alert">
                                    Archived chats and their files may be permanently deleted in affected Spaces.
                                    Worktrees and branches stay.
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
                            {saved && <Text role="status">Settings saved</Text>}
                        </Box>
                    )}
                </SettingsLayout.Page>
            )}
        </Box>
    );
}
function Choice({
    selected,
    disabled,
    items,
    change,
}: {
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
            items={[{ id: 'default', name: 'Default' }, ...items]}
        >
            {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
        </Select>
    );
}

const settingNames = {
    branchPrefix: 'Branch prefix',
    pullRequestAttribution: 'Pull request attribution',
    archiveRetention: 'Delete archived chats',
    delegation: 'Delegation',
};
function settingValue(key: keyof BackendSettings, value: BackendSettings[keyof BackendSettings]) {
    if (key === 'pullRequestAttribution') return value ? 'On' : 'Off';
    if (key === 'archiveRetention') return value === 'never' ? 'Never' : `${value} days`;
    if (typeof value === 'object')
        return `Workflows ${value.clowdyWorkflows === false ? 'off' : 'on'}, reduce usage at ${value.reduceUsageAt ?? 80}%, stop at ${value.stopUsageAt ?? 100}%`;
    return String(value ?? 'Default');
}
