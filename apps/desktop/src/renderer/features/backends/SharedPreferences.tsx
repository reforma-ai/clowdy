import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { useEffect, useState } from 'react';

import styles from './Backends.module.css';
import { backends } from './backendsStore';

import type { BackendSettingsDocument } from '@clowdy/protocol';
import type { SharedSpace } from './sharedSpaceDirectory';

export function SharedPreferences({ choice }: { choice: SharedSpace }) {
    const [doc, setDoc] = useState<BackendSettingsDocument>();
    const [team, setTeam] = useState<BackendSettingsDocument>();
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const path = '/v1/settings/user';
    const id = choice.connection.id;
    useEffect(() => {
        let active = true;
        backends.request<BackendSettingsDocument>(id, 'GET', path).then(
            value => {
                if (active) setDoc(value);
            },
            failure => {
                if (active) setError(String(failure));
            }
        );
        backends
            .request<BackendSettingsDocument>(
                id,
                'GET',
                `/v1/teams/${encodeURIComponent(choice.space.teamId)}/settings`
            )
            .then(
                value => {
                    if (active) setTeam(value);
                },
                () => undefined
            );
        return () => {
            active = false;
        };
    }, [id, choice.space.teamId]);
    return (
        <div className={styles.stack}>
            <Text>Member preferences</Text>
            {team && (
                <Text>
                    Team PR attribution policy:{' '}
                    {team.values.pullRequestAttribution === undefined
                        ? 'Default'
                        : team.values.pullRequestAttribution
                          ? 'On'
                          : 'Off'}
                </Text>
            )}
            {doc && (
                <Select
                    aria-label="Member PR attribution"
                    isDisabled={pending}
                    selectedKey={
                        doc.values.pullRequestAttribution === undefined
                            ? 'default'
                            : doc.values.pullRequestAttribution
                              ? 'on'
                              : 'off'
                    }
                    items={[
                        { id: 'default', label: 'Use default' },
                        { id: 'on', label: 'On' },
                        { id: 'off', label: 'Off' },
                    ]}
                    onSelectionChange={async (key: unknown) => {
                        const current = backends.connectionOf(id);
                        if (
                            pending ||
                            current?.backendId !== choice.connection.backendId ||
                            current?.user?.id !== choice.connection.user?.id
                        )
                            return;
                        if (key !== 'default' && key !== 'on' && key !== 'off') return;
                        setPending(true);
                        setError('');
                        const values = { ...doc.values };
                        if (key === 'default') delete values.pullRequestAttribution;
                        else values.pullRequestAttribution = key === 'on';
                        try {
                            setDoc(
                                await backends.request<BackendSettingsDocument>(id, 'PUT', path, {
                                    values,
                                    revision: doc.revision,
                                })
                            );
                        } catch (failure) {
                            setError(String(failure));
                            setDoc(undefined);
                        } finally {
                            setPending(false);
                        }
                    }}
                >
                    {item => <ListBoxItem id={item.id} text={item.label} />}
                </Select>
            )}
            {error && <Text>{error}</Text>}
        </div>
    );
}
