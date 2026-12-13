import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ARCHIVE_RETENTION_DAYS, backendSettingsSchema, branchPrefixProblem } from '@clowdy/protocol';
import { useEffect, useRef, useState } from 'react';

import { AuthError, auth, type Session } from '../auth';
import styles from './Administration.module.css';
import { SettingsLayout } from './AdminSettings';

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
                if (generation === epoch.current) setError(m.web_couldn_t_load_these_settings());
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
                        ? m.web_these_settings_changed_in_another_session_refresh_before_editing()
                        : m.web_couldn_t_save_these_settings_refresh_to_check_your_access()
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
                    <Button variant="bordered" size="md" onPress={unavailable}>
                        {m.web_refresh_access()}
                    </Button>
                </div>
            </div>
        );
    if (!document)
        return (
            <Text role="status" color="secondary">
                {m.web_loading_settings()}
            </Text>
        );
    // Nothing lies under personal preferences: unset there means the default.
    const unset = personal ? m.web_default() : m.web_inherited();
    const scope = personal
        ? m.web_used_wherever_your_organization_and_spaces_set_nothing()
        : spaceId
          ? m.web_used_by_everyone_in_this_space_wherever_the_organization_sets_nothing()
          : m.web_used_in_every_space_of_this_organization_ahead_of_space_and_personal_preferences();
    return (
        <SettingsLayout.Page>
            {effective && (
                <SettingsLayout.Section
                    title={m.web_in_effect()}
                    description={m.web_what_this_space_uses_now_and_which_setting_it_comes_from()}
                >
                    <SettingsLayout.Card divided>
                        {(Object.keys(settingNames) as (keyof BackendSettings)[])
                            .filter(key => key in effective.values)
                            .map(key => (
                                <SettingsLayout.Row
                                    key={key}
                                    title={settingNames[key]}
                                    description={SOURCES[effective.sources[key] ?? 'default'] ?? m.web_default()}
                                >
                                    <Text variant="sm">{settingValue(key, effective.values[key])}</Text>
                                </SettingsLayout.Row>
                            ))}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            <SettingsLayout.Section
                title={
                    personal
                        ? m.web_your_preferences()
                        : spaceId
                          ? m.web_space_preferences()
                          : m.web_organization_policy()
                }
                description={
                    archived
                        ? m.web_restore_this_space_to_change_its_preferences()
                        : admin
                          ? scope
                          : m.web_policy_readonly({ scope })
                }
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={m.web_branch_prefix()}
                        description={
                            branchPrefixProblem(values.branchPrefix ?? '') ??
                            (personal
                                ? m.web_default_clowdy()
                                : spaceId
                                  ? m.web_inherited_each_person_s_preference()
                                  : m.web_inherited_the_space_or_each_person_s_preference())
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
                    <SettingsLayout.Row
                        title={m.web_clowdy_attribution()}
                        description={m.web_default_on()}
                        controlWidth="14rem"
                    >
                        <Choice
                            unset={unset}
                            disabled={disabled}
                            selected={
                                values.pullRequestAttribution === undefined
                                    ? 'default'
                                    : String(values.pullRequestAttribution)
                            }
                            items={[
                                {
                                    id: 'true',
                                    get name() {
                                        return m.web_on();
                                    },
                                },
                                {
                                    id: 'false',
                                    get name() {
                                        return m.web_off();
                                    },
                                },
                            ]}
                            change={key =>
                                change('pullRequestAttribution', key === 'default' ? undefined : key === 'true')
                            }
                        />
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={m.web_delete_archived_chats()}
                        description={m.web_default_30_days()}
                        controlWidth="14rem"
                    >
                        <Choice
                            unset={unset}
                            disabled={disabled}
                            selected={String(values.archiveRetention ?? 'default')}
                            items={[
                                {
                                    id: 'never',
                                    get name() {
                                        return m.web_never();
                                    },
                                },
                                ...ARCHIVE_RETENTION_DAYS.map(days => ({
                                    id: String(days),
                                    name: m.web_days({ count: days }),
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
                        title={m.web_delegation()}
                        description={m.web_delegation_default({ value: delegationValue({}) })}
                        controlWidth="14rem"
                    >
                        <Choice
                            unset={unset}
                            disabled={disabled}
                            selected={delegation ? 'override' : 'default'}
                            items={[
                                {
                                    id: 'override',
                                    get name() {
                                        return m.web_override();
                                    },
                                },
                            ]}
                            change={key => change('delegation', key === 'default' ? undefined : {})}
                        />
                    </SettingsLayout.Row>
                    {delegation && (
                        <>
                            <SettingsLayout.Row title={m.web_clowdy_workflows()}>
                                <Switch
                                    isDisabled={disabled}
                                    isSelected={delegation.clowdyWorkflows !== false}
                                    onChange={value => change('delegation', { ...delegation, clowdyWorkflows: value })}
                                />
                            </SettingsLayout.Row>
                            <SettingsLayout.Row
                                title={m.web_reduce_usage_at()}
                                description={m.desktop_settings_copy_choose_models_less_often_as_their_provider_quota_fills_up()}
                                controlWidth="14rem"
                            >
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
                            <SettingsLayout.Row
                                title={m.web_stop_usage_at()}
                                description={m.desktop_settings_copy_do_not_choose_a_model_whose_provider_quota_reaches_this_level()}
                                controlWidth="14rem"
                            >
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
                            {m.web_archived_chats_and_their_files_may_be_permanently_deleted_in_affected_spaces_worktrees_and_branches_stay()}
                        </Text>
                    )}
                    <div className={styles.actions}>
                        <Button
                            color={confirmation ? 'danger' : 'primary'}
                            isPending={pending}
                            isDisabled={pending || !backendSettingsSchema.safeParse(values).success}
                            onPress={() => void save()}
                        >
                            {confirmation ? m.web_confirm_retention_and_save() : m.web_save_settings()}
                        </Button>
                        {confirmation && <Button onPress={() => setConfirmation(false)}>{m.web_cancel()}</Button>}
                    </div>
                    {saved && (
                        <Text role="status" color="secondary">
                            {m.web_settings_saved()}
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
    get team() {
        return m.web_organization_policy();
    },
    get space() {
        return m.web_space_preference();
    },
    get user() {
        return m.web_your_preference();
    },
    get default() {
        return m.web_default();
    },
};
const settingNames = {
    get branchPrefix() {
        return m.web_branch_prefix();
    },
    get pullRequestAttribution() {
        return m.web_clowdy_attribution();
    },
    get archiveRetention() {
        return m.web_delete_archived_chats();
    },
    get delegation() {
        return m.web_delegation();
    },
};
function settingValue(key: keyof BackendSettings, value: BackendSettings[keyof BackendSettings]) {
    if (key === 'pullRequestAttribution') return value ? m.web_on() : m.web_off();
    if (key === 'archiveRetention') return value === 'never' ? m.web_never() : m.web_days({ count: Number(value) });
    if (typeof value === 'object') return delegationValue(value);
    return String(value ?? m.web_default());
}
/** Delegation in a line, in the words the desktop uses for it too: `Workflows on, reduce at 80%, stop at 100%`. */
function delegationValue(value: NonNullable<BackendSettings['delegation']>) {
    return m.web_delegation_value({
        state: value.clowdyWorkflows === false ? m.web_off() : m.web_on(),
        reduce: value.reduceUsageAt ?? 80,
        stop: value.stopUsageAt ?? 100,
    });
}
