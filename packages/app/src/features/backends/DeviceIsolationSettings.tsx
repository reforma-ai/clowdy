import { Alert, AlertDescription } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, ListBoxItem, RowControls } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { agentIsolationPolicySchema } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { isUnknownRequest } from '../../daemon/transport';
import { displayError } from '../../shared/i18nDaemon';
import { ReadFailed } from '../settings/ReadFailed';
import styles from './DeviceIsolationSettings.module.css';

import type { AgentIsolationPolicy, AgentIsolationSettings, AgentIsolationSupport } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

type PathGrant = AgentIsolationPolicy['paths'][number];

const ACCESS_OPTIONS: { id: PathGrant['access']; label: string }[] = [
    {
        id: 'read',
        get label() {
            return m.device_isolation_access_read();
        },
    },
    {
        id: 'write',
        get label() {
            return m.device_isolation_access_write();
        },
    },
];

const NETWORK_OPTIONS: {
    id: AgentIsolationPolicy['network'];
    label: string;
    description: string;
}[] = [
    {
        id: 'clowdy',
        get label() {
            return m.device_isolation_network_clowdy();
        },
        get description() {
            return m.device_isolation_network_clowdy_description();
        },
    },
    {
        id: 'local-models',
        get label() {
            return m.device_isolation_network_models();
        },
        get description() {
            return m.device_isolation_network_models_description();
        },
    },
    {
        id: 'device',
        get label() {
            return m.device_isolation_network_device();
        },
        get description() {
            return m.device_isolation_network_device_description();
        },
    },
];

function supportMessage(support: Extract<AgentIsolationSupport, { available: false }>): string {
    switch (support.reasonCode) {
        case 'linux-required':
            return m.device_isolation_linux_required();
        case 'bubblewrap-missing':
            return m.device_isolation_bubblewrap_missing();
        case 'bubblewrap-version':
            return m.device_isolation_bubblewrap_version();
        case 'bubblewrap-unavailable':
            return m.device_isolation_bubblewrap_unavailable();
        default:
            return support.reason;
    }
}

export function DeviceIsolationSettings({
    transport,
    onPendingChange,
}: {
    transport: Transport;
    onPendingChange: (pending: boolean) => void;
}) {
    const [settings, setSettings] = useState<AgentIsolationSettings>();
    const [failure, setFailure] = useState<{ message: string; upgrade: boolean }>();
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const request = new AbortController();
        void transport.getAgentIsolationSettings(request.signal).then(
            result => {
                if (!request.signal.aborted) setSettings(result);
            },
            error => {
                if (request.signal.aborted) return;
                setFailure({ message: displayError(error), upgrade: isUnknownRequest(error) });
            }
        );
        return () => request.abort();
    }, [transport, attempt]);

    if (failure) {
        return failure.upgrade ? (
            <SettingsLayout.EmptyCard label={failure.message} />
        ) : (
            <ReadFailed
                message={failure.message}
                onRetry={() => {
                    setFailure(undefined);
                    setAttempt(attempt => attempt + 1);
                }}
            />
        );
    }
    if (!settings) return <SettingsLayout.Loading label={m.desktop_settings_copy_loading()} />;

    return <IsolationPolicyForm initial={settings} transport={transport} onPendingChange={onPendingChange} />;
}

function IsolationPolicyForm({
    initial,
    transport,
    onPendingChange,
}: {
    initial: AgentIsolationSettings;
    transport: Transport;
    onPendingChange: (pending: boolean) => void;
}) {
    const [settings, setSettings] = useState(initial);
    const [draft, setDraft] = useState(initial.policy);
    const [portText, setPortText] = useState(initial.policy.modelPorts.join(', '));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();
    const usesModelPorts = draft.network === 'local-models';
    const validPorts = agentIsolationPolicySchema.shape.modelPorts.safeParse(
        portText.trim()
            ? portText.split(',').map(port => (/^\d{1,5}$/.test(port.trim()) ? Number(port.trim()) : NaN))
            : []
    );
    const invalidPorts = usesModelPorts && !validPorts.success;
    const policy: AgentIsolationPolicy = {
        ...draft,
        modelPorts: validPorts.success ? validPorts.data : draft.modelPorts,
    };
    const network = NETWORK_OPTIONS.find(option => option.id === draft.network)!;
    const canSave =
        !saving &&
        !invalidPorts &&
        (settings.support.available || !policy.enabled) &&
        JSON.stringify(settings.policy) !== JSON.stringify(policy);

    const change = (patch: Partial<AgentIsolationPolicy>) => {
        setDraft(current => ({ ...current, ...patch }));
        setError(undefined);
    };
    const save = async () => {
        if (!canSave) return;
        setSaving(true);
        setError(undefined);
        onPendingChange(true);
        try {
            const result = await transport.setAgentIsolationPolicy(policy);
            setSettings(result);
            setDraft(result.policy);
            setPortText(result.policy.modelPorts.join(', '));
        } catch (failure) {
            setError(displayError(failure));
        } finally {
            onPendingChange(false);
            setSaving(false);
        }
    };

    return (
        <>
            {!settings.support.available && (
                <Alert color="warning">
                    <AlertDescription>{supportMessage(settings.support)}</AlertDescription>
                </Alert>
            )}
            <SettingsLayout.Card>
                <SettingsLayout.Row title={m.device_isolation_title()} description={m.device_isolation_description()}>
                    <Switch
                        size="sm"
                        aria-label={m.device_isolation_title()}
                        isSelected={draft.enabled}
                        isDisabled={saving || (!settings.support.available && !draft.enabled)}
                        onChange={enabled => change({ enabled })}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
            <PathGrants paths={draft.paths} disabled={saving} onChange={paths => change({ paths })} />
            <SettingsLayout.Card divided>
                <SettingsLayout.Row title={m.device_isolation_network()} description={network.description}>
                    <Select
                        size="sm"
                        aria-label={m.device_isolation_network()}
                        items={NETWORK_OPTIONS}
                        selectedKey={draft.network}
                        isDisabled={saving}
                        onSelectionChange={(key: unknown) => {
                            const option = NETWORK_OPTIONS.find(option => option.id === key);
                            if (option) change({ network: option.id });
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
                {usesModelPorts && (
                    <SettingsLayout.Row
                        stacked
                        title={m.device_isolation_model_ports()}
                        description={m.device_isolation_model_ports_description()}
                        footer={
                            invalidPorts && (
                                <Text variant="sm" color="danger" role="alert">
                                    {m.device_isolation_model_ports_invalid()}
                                </Text>
                            )
                        }
                    >
                        <Input
                            type="text"
                            size="sm"
                            htmlSize={20}
                            aria-label={m.device_isolation_model_ports()}
                            value={portText}
                            placeholder="11434, 1234"
                            isDisabled={saving}
                            isInvalid={invalidPorts}
                            onChange={value => {
                                setPortText(value);
                                setError(undefined);
                            }}
                        />
                    </SettingsLayout.Row>
                )}
            </SettingsLayout.Card>
            {error && (
                <Text variant="sm" color="danger" role="alert">
                    {error}
                </Text>
            )}
            <div className={styles.actions}>
                <Button size="sm" color="contrast" isDisabled={!canSave} isPending={saving} onPress={save}>
                    {m.common_save()}
                </Button>
            </div>
        </>
    );
}

function PathGrants({
    paths,
    disabled,
    onChange,
}: {
    paths: PathGrant[];
    disabled: boolean;
    onChange: (paths: PathGrant[]) => void;
}) {
    const [path, setPath] = useState<string>();
    const [pathError, setPathError] = useState<string>();
    const add = () => {
        if (!path || disabled) return;
        const result = agentIsolationPolicySchema.shape.paths.element.safeParse({ path: path.trim(), access: 'read' });
        if (!result.success) {
            setPathError(m.device_isolation_path_invalid());
            return;
        }
        if (paths.some(grant => grant.path === result.data.path)) {
            setPathError(m.device_isolation_path_duplicate());
            return;
        }
        onChange([...paths, result.data]);
        setPath(undefined);
    };

    return (
        <SettingsLayout.Card divided>
            <SettingsLayout.Row title={m.device_isolation_paths()} description={m.device_isolation_space_paths()}>
                {path === undefined && (
                    <Button
                        size="sm"
                        isDisabled={disabled || paths.length >= 32}
                        onPress={() => {
                            setPath('');
                            setPathError(undefined);
                        }}
                    >
                        {m.device_isolation_add_folder()}
                    </Button>
                )}
            </SettingsLayout.Row>
            {paths.length > 0 && (
                <GridList
                    aria-label={m.device_isolation_paths()}
                    className={styles.pathList}
                    items={paths}
                    keyboardNavigationBehavior="tab"
                    dependencies={[disabled, onChange]}
                >
                    {grant => (
                        <GridListItem id={grant.path} textValue={grant.path}>
                            <Slot as="div" slot="label">
                                <SettingsLayout.Row title={<Text className={styles.path}>{grant.path}</Text>}>
                                    <RowControls className={styles.pathControls}>
                                        <Select
                                            size="sm"
                                            aria-label={m.device_isolation_path_access({ path: grant.path })}
                                            items={ACCESS_OPTIONS}
                                            selectedKey={grant.access}
                                            isDisabled={disabled}
                                            onSelectionChange={(key: unknown) => {
                                                if (key === 'read' || key === 'write') {
                                                    onChange(
                                                        paths.map(item =>
                                                            item.path === grant.path ? { ...item, access: key } : item
                                                        )
                                                    );
                                                }
                                            }}
                                        >
                                            {option => <ListBoxItem id={option.id} text={option.label} />}
                                        </Select>
                                        <Button
                                            size="sm"
                                            isDisabled={disabled}
                                            aria-label={m.device_isolation_remove_path({ path: grant.path })}
                                            onPress={() => onChange(paths.filter(item => item.path !== grant.path))}
                                        >
                                            {m.common_remove()}
                                        </Button>
                                    </RowControls>
                                </SettingsLayout.Row>
                            </Slot>
                        </GridListItem>
                    )}
                </GridList>
            )}
            {path !== undefined && (
                <SettingsLayout.Row
                    stacked
                    title={m.device_isolation_path()}
                    footer={
                        pathError && (
                            <Text variant="sm" color="danger" role="alert">
                                {pathError}
                            </Text>
                        )
                    }
                >
                    <div className={styles.pathControls}>
                        <Input
                            type="text"
                            size="sm"
                            htmlSize={20}
                            autoFocus
                            aria-label={m.device_isolation_path()}
                            placeholder="/path/to/folder"
                            value={path}
                            isDisabled={disabled}
                            isInvalid={pathError !== undefined}
                            onSubmit={add}
                            onChange={value => {
                                setPath(value);
                                setPathError(undefined);
                            }}
                        />
                        <Button size="sm" isDisabled={disabled || !path.trim()} onPress={add}>
                            {m.device_isolation_add_folder()}
                        </Button>
                        <Button size="sm" isDisabled={disabled} onPress={() => setPath(undefined)}>
                            {m.common_cancel()}
                        </Button>
                    </div>
                </SettingsLayout.Row>
            )}
        </SettingsLayout.Card>
    );
}
