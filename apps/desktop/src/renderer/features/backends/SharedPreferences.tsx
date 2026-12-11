import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { ARCHIVE_RETENTION_DAYS, backendSettingsSchema, branchPrefixOf, branchPrefixProblem } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { backends } from './backendsStore';
import { ManageAdministration } from './ManageAdministration';
import { keyOf } from './sharedSpaceDirectory';
import { Waiting } from './Waiting';

import type { BackendResolvedSettings, BackendSettings, BackendSettingsScope } from '@clowdy/protocol';
import type { SharedSpace } from './sharedSpaceDirectory';

export const SharedPreferences = observer(function SharedPreferences({ choice }: { choice: SharedSpace }) {
    const current = backends.connectionOf(choice.connection.id);
    if (
        !current ||
        !backends.connected.includes(current) ||
        current.backendId !== choice.connection.backendId ||
        current.user?.id !== choice.connection.user?.id
    )
        return (
            <Text variant="sm" color="secondary">
                Shared preferences unavailable
            </Text>
        );
    return <Preferences key={keyOf(choice)} choice={choice} />;
});

function Preferences({ choice }: { choice: SharedSpace }) {
    const { connection, space } = choice;
    const [data, setData] = useState<BackendResolvedSettings>();
    const [admin, setAdmin] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const lifetime = useRef(0);
    const mounted = useRef(false);
    const reads = useRef(0);
    const writing = useRef(false);
    const base = `/v1/spaces/${encodeURIComponent(space.id)}/settings`;
    const team = `/v1/teams/${encodeURIComponent(space.teamId)}/settings`;
    const current = () =>
        backends.connected.some(
            candidate =>
                candidate.id === connection.id &&
                candidate.backendId === connection.backendId &&
                candidate.user?.id === connection.user?.id
        );
    async function read() {
        const resolved = await backends.request<BackendResolvedSettings>(connection.id, 'GET', base + '/resolved');
        return { resolved, admin: resolved.canEditPolicy === true };
    }
    useEffect(() => {
        const generation = ++lifetime.current;
        mounted.current = true;
        async function refresh() {
            if (writing.current) return;
            const sequence = ++reads.current;
            try {
                const result = await read();
                if (generation !== lifetime.current || sequence !== reads.current || !current() || writing.current)
                    return;
                setData(result.resolved);
                setAdmin(result.admin);
                setError('');
            } catch {
                if (generation !== lifetime.current || sequence !== reads.current || writing.current) return;
                setData(undefined);
                setAdmin(false);
                setError("Couldn't read shared preferences");
            }
        }
        void refresh();
        const timer = setInterval(refresh, 10_000);
        return () => {
            mounted.current = false;
            ++lifetime.current;
            clearInterval(timer);
        };
    }, [connection.id, connection.backendId, connection.user?.id, space.id, space.teamId]);

    async function save(scope: BackendSettingsScope, values: BackendSettings) {
        if (!mounted.current || !data || writing.current || !current() || (scope !== 'user' && !admin)) return;
        if (!backendSettingsSchema.safeParse(values).success) return;
        writing.current = true;
        ++reads.current;
        const generation = lifetime.current;
        setPending(true);
        try {
            const before = await read();
            if (!current() || generation !== lifetime.current) return;
            if ((scope !== 'user' && !before.admin) || before.resolved[scope].revision !== data[scope].revision) {
                setData(before.resolved);
                setAdmin(before.admin);
                setError('Preferences changed, try again');
                return;
            }
            await backends.request(
                connection.id,
                'PUT',
                scope === 'user' ? '/v1/settings/user' : scope === 'team' ? team : base,
                {
                    values,
                    revision: data[scope].revision,
                }
            );
            if (!current()) return;
            const result = await read();
            if (generation !== lifetime.current || !current()) return;
            setData(result.resolved);
            setAdmin(result.admin);
            setError('');
        } catch {
            if (generation !== lifetime.current) return;
            setData(undefined);
            setAdmin(false);
            setError("Couldn't save shared preferences");
        } finally {
            writing.current = false;
            setPending(false);
        }
    }

    return (
        <SettingsLayout.Page>
            {/* The backend on this computer has no web pages: the settings below are all there is. */}
            {backends.bridge && connection.kind !== 'local' && !connection.ssh && (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Web administration"
                        description={`Opens ${connection.name} in your browser`}
                    >
                        <ManageAdministration
                            bridge={backends.bridge}
                            connectionId={connection.id}
                            scope={{ organizationId: space.teamId, spaceId: space.id }}
                            label="Manage Space"
                        />
                        <ManageAdministration
                            bridge={backends.bridge}
                            connectionId={connection.id}
                            scope={{ organizationId: space.teamId }}
                            label="Manage Organization"
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            )}
            {error && (
                <Text variant="sm" role="alert" color="danger">
                    {error}
                </Text>
            )}
            {!data && !error && <Waiting />}
            {data &&
                (['user', 'space', 'team'] as const).map(scope => (
                    <PreferenceCard
                        key={scope}
                        scope={scope}
                        data={data}
                        disabled={pending || (scope !== 'user' && !admin)}
                        readOnly={scope !== 'user' && !admin}
                        save={values => save(scope, values)}
                    />
                ))}
        </SettingsLayout.Page>
    );
}

const SOURCE = { default: 'Default', user: 'Your preference', space: 'Space preference', team: 'Organization policy' };

function PreferenceCard({
    scope,
    data,
    disabled,
    readOnly,
    save,
}: {
    scope: BackendSettingsScope;
    data: BackendResolvedSettings;
    disabled: boolean;
    readOnly: boolean;
    save: (values: BackendSettings) => Promise<void>;
}) {
    const values = data[scope].values;
    function change<K extends keyof BackendSettings>(key: K, value: BackendSettings[K]) {
        const next = { ...values };
        if (value === undefined) delete next[key];
        else next[key] = value;
        return save(next);
    }
    const source = (key: keyof BackendSettings) => SOURCE[data.sources[key] ?? 'default'];
    const description = (key: keyof BackendSettings, value: string) => `${source(key)}: ${value}`;
    const branch = values.branchPrefix;
    const [draft, setDraft] = useState<string>();
    const problem = draft === undefined ? undefined : branchPrefixProblem(draft);
    const delegation = values.delegation;
    const effectiveDelegation = data.values.delegation;
    const yesNo = [
        { id: 'on', label: 'On' },
        { id: 'off', label: 'Off' },
    ];
    const retention = (value: BackendSettings['archiveRetention']) =>
        value === 'never' ? 'Never' : `${value ?? 30} days`;
    const boolKey = (value: boolean | undefined) => (value === undefined ? 'inherit' : value ? 'on' : 'off');
    // Nothing lies under personal preferences: unset there means the default, as on the web pages.
    const unset = scope === 'user' ? 'Default' : 'Inherited';
    return (
        <SettingsLayout.Section
            title={
                scope === 'user' ? 'Your preferences' : scope === 'space' ? 'Space preferences' : 'Organization policy'
            }
            aside={
                readOnly ? (
                    <Text variant="sm" color="secondary">
                        Admin only
                    </Text>
                ) : undefined
            }
        >
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title="Branch prefix"
                    description={problem ?? description('branchPrefix', branchPrefixOf(data.values.branchPrefix))}
                    controlWidth="12rem"
                >
                    <Input
                        type="text"
                        size="sm"
                        variant="bordered"
                        value={draft ?? branch ?? ''}
                        placeholder={unset}
                        isDisabled={disabled}
                        isInvalid={!!problem}
                        maxLength={500}
                        onChange={setDraft}
                        onBlur={() => {
                            if (draft !== undefined && !problem) {
                                change('branchPrefix', draft.trim() || undefined);
                                setDraft(undefined);
                            }
                        }}
                        onKeyDown={event => {
                            if (event.key === 'Enter') event.currentTarget.blur();
                        }}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title="Clowdy attribution"
                    controlWidth="12rem"
                    description={description(
                        'pullRequestAttribution',
                        data.values.pullRequestAttribution ? 'On' : 'Off'
                    )}
                >
                    <Choice
                        unset={unset}
                        disabled={disabled}
                        selected={boolKey(values.pullRequestAttribution)}
                        items={yesNo}
                        onChange={key => change('pullRequestAttribution', key === 'inherit' ? undefined : key === 'on')}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title="Delete archived chats"
                    controlWidth="12rem"
                    description={description('archiveRetention', retention(data.values.archiveRetention))}
                >
                    <Choice
                        unset={unset}
                        disabled={disabled}
                        selected={String(values.archiveRetention ?? 'inherit')}
                        items={[
                            { id: 'never', label: 'Never' },
                            ...ARCHIVE_RETENTION_DAYS.map(days => ({ id: String(days), label: retention(days) })),
                        ]}
                        onChange={key => {
                            const next =
                                key === 'inherit'
                                    ? undefined
                                    : key === 'never'
                                      ? 'never'
                                      : ARCHIVE_RETENTION_DAYS.find(days => String(days) === key);
                            if (next === values.archiveRetention) return;
                            if (next === 'never') {
                                change('archiveRetention', next);
                                return;
                            }
                            openConfirmModal({
                                title: 'Change archive retention?',
                                message:
                                    'Archived chats and their files may be permanently deleted in affected Spaces. Worktrees and branches stay.',
                                confirmLabel: 'Change retention',
                                destructive: true,
                                initialFocus: 'cancel',
                                onConfirm: () => change('archiveRetention', next),
                            });
                        }}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title="Delegation"
                    controlWidth="12rem"
                    description={description(
                        'delegation',
                        `Workflows ${effectiveDelegation?.clowdyWorkflows === false ? 'off' : 'on'}, reduce at ${effectiveDelegation?.reduceUsageAt ?? 80}%, stop at ${effectiveDelegation?.stopUsageAt ?? 100}%`
                    )}
                >
                    <Choice
                        unset={unset}
                        disabled={disabled}
                        selected={delegation === undefined ? 'inherit' : 'override'}
                        items={[{ id: 'override', label: 'Override' }]}
                        onChange={key => change('delegation', key === 'inherit' ? undefined : (delegation ?? {}))}
                    />
                </SettingsLayout.Row>
                {delegation !== undefined && (
                    <>
                        <SettingsLayout.Row title="Clowdy workflows">
                            <Switch
                                size="sm"
                                isDisabled={disabled}
                                isSelected={delegation.clowdyWorkflows !== false}
                                onChange={enabled => change('delegation', { ...delegation, clowdyWorkflows: enabled })}
                            />
                        </SettingsLayout.Row>
                        <SettingsLayout.Row title="Reduce usage at" controlWidth="12rem">
                            <Input
                                type="number"
                                size="sm"
                                suffix="%"
                                minValue={0}
                                maxValue={(delegation.stopUsageAt ?? 100) - 1}
                                isDisabled={disabled}
                                value={delegation.reduceUsageAt ?? 80}
                                onChange={value => {
                                    if (
                                        Number.isSafeInteger(value) &&
                                        value >= 0 &&
                                        value < (delegation.stopUsageAt ?? 100)
                                    )
                                        change('delegation', { ...delegation, reduceUsageAt: value });
                                }}
                            />
                        </SettingsLayout.Row>
                        <SettingsLayout.Row title="Stop usage at" controlWidth="12rem">
                            <Input
                                type="number"
                                size="sm"
                                suffix="%"
                                minValue={(delegation.reduceUsageAt ?? 80) + 1}
                                maxValue={100}
                                isDisabled={disabled}
                                value={delegation.stopUsageAt ?? 100}
                                onChange={value => {
                                    if (
                                        Number.isSafeInteger(value) &&
                                        value <= 100 &&
                                        value > (delegation.reduceUsageAt ?? 80)
                                    )
                                        change('delegation', { ...delegation, stopUsageAt: value });
                                }}
                            />
                        </SettingsLayout.Row>
                    </>
                )}
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

function Choice({
    unset,
    selected,
    disabled,
    items,
    onChange,
}: {
    /** The name of the choice that sets nothing here. */
    unset: string;
    selected: string;
    disabled: boolean;
    items: { id: string; label: string }[];
    onChange: (key: string) => void;
}) {
    return (
        <Select
            size="sm"
            isDisabled={disabled}
            selectedKey={selected}
            items={[{ id: 'inherit', label: unset }, ...items]}
            onSelectionChange={(key: unknown) => {
                if (typeof key === 'string') onChange(key);
            }}
        >
            {item => <ListBoxItem id={item.id} text={item.label} />}
        </Select>
    );
}
