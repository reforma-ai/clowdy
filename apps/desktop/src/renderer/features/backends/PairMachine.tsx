import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { useNow } from '../../shared/useNow';
import { CopyField } from '../remote/CopyField';
import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { createPairing, pairThisComputer } from './backendActions';
import { expiryLabel, membershipOn, pairCommand } from './backendsView';

import type { BackendPairing } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

/** How long the code still works, counted down while it is shown. */
function Expiry({ expiresAt }: { expiresAt: number }) {
    const now = useNow(15_000);

    return (
        <Text variant="sm" color="secondary" role="status">
            {`${expiryLabel(expiresAt, now)}. Run this on the computer to add.`}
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
    const [failure, setFailure] = useState('');
    const paired = membershipOn(store.worker.memberships, connection.backendId) !== undefined;
    const local = connection.kind === 'local';

    const pinnedCa = connection.ca !== null;
    const enrollmentUrl = connection.ssh ? undefined : local ? connection.networkUrl : connection.url;

    const run = async (kind: 'code' | 'self', action: () => Promise<void>) => {
        setRunning(kind);
        setFailure('');

        try {
            await action();
        } catch (error) {
            setFailure(reasonOf(error));
        } finally {
            setRunning(undefined);
        }
    };

    return (
        <SettingsLayout.Card divided>
            <SettingsLayout.Row
                title="Add a machine"
                description={`Machines are enrolled to ${connection.user?.name ?? 'your account'} on ${connection.name}`}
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
                                    toast.success({ message: 'This computer is paired' });
                                })
                            }
                        >
                            Add this computer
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
                            Pair a machine
                        </Button>
                    )}
                </div>
            </SettingsLayout.Row>
            {connection.ssh && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="secondary">
                        Machine enrollment is unavailable over SSH: a machine needs an address it can reach on its own
                    </Text>
                </SettingsLayout.Block>
            )}
            {paired && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="secondary">
                        This computer is enrolled on this backend
                    </Text>
                </SettingsLayout.Block>
            )}
            {local && (
                <SettingsLayout.Block className={styles.stack}>
                    <Text variant="sm" color="secondary">
                        {enrollmentUrl
                            ? `Network enrollment is enabled at ${enrollmentUrl}`
                            : 'Network enrollment is off'}
                    </Text>
                    <Text variant="sm" color="secondary">
                        Enable network enrollment with network.json in the backend data folder using an HTTPS address, a
                        matching TLS certificate and private key. Other computers must trust the certificate authority
                        and reach that address through your firewall. Changes apply when the backend next starts; Retry
                        does not restart a running backend
                    </Text>
                    <CopyField
                        label="Example network.json"
                        value={JSON.stringify(
                            {
                                enabled: true,
                                hostname: '0.0.0.0',
                                port: 8443,
                                url: 'https://my-machine.example:8443',
                                certFile: '/absolute/private/cert-chain.pem',
                                keyFile: '/absolute/private/key.pem',
                            },
                            null,
                            4
                        )}
                    />
                    <Text variant="sm" color="secondary">
                        Replace the example address and file paths with your own. The certificate must match the address
                        and be current; keep the private key on this computer
                    </Text>
                    <Text variant="sm" color="secondary">
                        To recover private access, stop the backend, remove network.json or set enabled to false, then
                        start it again. Existing data and enrollment stay in place
                    </Text>
                </SettingsLayout.Block>
            )}
            {pairing && (
                <SettingsLayout.Block className={styles.stack}>
                    <CopyField label="Pairing code" value={pairing.code} />
                    <Expiry expiresAt={pairing.expiresAt} />
                    <Text variant="sm" color="secondary">
                        Enrollment starts as personal access. Organization sharing and Space grants are managed
                        separately
                    </Text>
                    {local && (
                        <Text variant="sm" color="secondary">
                            If this backend uses a private certificate authority, copy its public CA certificate to the
                            other computer as ca.pem and add --ca ca.pem to the command
                        </Text>
                    )}
                    <CopyField
                        label="Pair command for a Linux server"
                        value={pairCommand(enrollmentUrl ?? connection.url, pairing.code, { pinnedCa })}
                    />
                    <Text variant="sm" color="secondary">
                        Run it on a server set up with the Clowdy server package. The machine is named after its host.
                        On a computer with the Clowdy app, sign in or add this server in Settings &gt; Clowdy Cloud and
                        choose Add this computer instead.
                    </Text>
                    <CopyField
                        label="From a source checkout, in apps/daemon"
                        value={pairCommand(enrollmentUrl ?? connection.url, pairing.code, { pinnedCa, form: 'source' })}
                    />
                </SettingsLayout.Block>
            )}
            {failure && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="danger" role="alert">
                        {failure}
                    </Text>
                </SettingsLayout.Block>
            )}
        </SettingsLayout.Card>
    );
}
