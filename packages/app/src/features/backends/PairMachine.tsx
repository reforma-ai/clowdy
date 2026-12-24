import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { useNow } from '../../shared/useNow';
import { CopyField } from '../remote/CopyField';
import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { createPairing, pairThisComputer } from './backendActions';
import { expiryLabel, membershipOn, pairCommand } from './backendsView';

import type { BackendPairing } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

/** How long the code still works, counted down while it is shown. */
function Expiry({ expiresAt }: { expiresAt: number }) {
    const now = useNow(15_000);

    return (
        <Text variant="sm" color="secondary" role="status">
            {m.desktop_connections__v0_run_this_on_the_computer_to_add({ v0: expiryLabel(expiresAt, now) })}
        </Text>
    );
}

/**
 * The two ways to add a machine to a backend: a one-time code to run on another computer, and Add this computer, which makes the code
 * and redeems it through the daemon. A code works once and ends 10 minutes after it was made.
 */
export function PairMachine({ store, connection }: { store: Backends; connection: BackendConnection }) {
    const [pairing, setPairing] = useState<BackendPairing>();
    const [running, setRunning] = useState<'code' | 'self'>();
    const [failure, setFailure] = useState<string | Error>('');
    const paired = membershipOn(store.worker.memberships, connection.backendId) !== undefined;
    const pinnedCa = connection.ca !== null;
    const enrollmentUrl = connection.ssh ? undefined : connection.url;

    const run = async (kind: 'code' | 'self', action: () => Promise<void>) => {
        setRunning(kind);
        setFailure('');

        try {
            await action();
        } catch (error) {
            setFailure(error instanceof Error ? error : String(error));
        } finally {
            setRunning(undefined);
        }
    };

    return (
        <SettingsLayout.Card divided>
            <SettingsLayout.Row
                title={m.desktop_connections_add_a_machine()}
                description={m.desktop_connections_machines_are_enrolled_to_v0_on_v1({
                    v0: connection.user?.name ?? 'your account',
                    v1: connection.name,
                })}
            >
                <div className={styles.actions}>
                    {!paired && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'self'}
                            isDisabled={!!connection.ssh || running === 'code'}
                            onPress={() =>
                                void run('self', async () => {
                                    await pairThisComputer(store, connection);
                                    toast.success({ message: m.desktop_connections_this_computer_is_paired() });
                                })
                            }
                        >
                            {m.desktop_connections_add_this_computer()}
                        </Button>
                    )}
                    {enrollmentUrl && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'code'}
                            isDisabled={running === 'self'}
                            onPress={() =>
                                void run('code', async () => setPairing(await createPairing(store, connection)))
                            }
                        >
                            {m.desktop_connections_pair_a_machine()}
                        </Button>
                    )}
                </div>
            </SettingsLayout.Row>
            {connection.ssh && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="secondary">
                        {m.desktop_connections_machine_enrollment_is_unavailable_over_ssh_a_machine_needs_an_address_it_can_reach_on_its_own()}
                    </Text>
                </SettingsLayout.Block>
            )}
            {paired && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="secondary">
                        {m.desktop_connections_this_computer_is_enrolled_on_this_backend()}
                    </Text>
                </SettingsLayout.Block>
            )}
            {pairing && (
                <SettingsLayout.Block className={styles.stack}>
                    <CopyField label={m.desktop_connections_pairing_code()} value={pairing.code} />
                    <Expiry expiresAt={pairing.expiresAt} />
                    <CopyField
                        label={m.desktop_connections_pair_command_for_a_linux_server()}
                        value={pairCommand(enrollmentUrl ?? connection.url, pairing.code, { pinnedCa })}
                    />
                    <Text variant="sm" color="secondary">
                        {m.desktop_connections_server_setup_instructions()}
                    </Text>
                    <CopyField
                        label={m.desktop_connections_from_a_source_checkout_in_apps_daemon()}
                        value={pairCommand(enrollmentUrl ?? connection.url, pairing.code, { pinnedCa, form: 'source' })}
                    />
                </SettingsLayout.Block>
            )}
            {failure && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="danger" role="alert">
                        {failure ? reasonOf(failure) : ''}
                    </Text>
                </SettingsLayout.Block>
            )}
        </SettingsLayout.Card>
    );
}
