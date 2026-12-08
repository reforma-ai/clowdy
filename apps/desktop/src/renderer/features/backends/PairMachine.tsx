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
    // The local backend listens on this computer's loopback only: no other computer can pair with it.
    const local = connection.kind === 'local';

    if (local && paired) return null;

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
                description={
                    local
                        ? 'Make this computer a machine of its own backend'
                        : 'Pair another computer with a one-time code, or make this one a machine of the backend'
                }
            >
                <div className={styles.actions}>
                    {!paired && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'self'}
                            isDisabled={running === 'code'}
                            onPress={() =>
                                void run('self', async () => {
                                    await pairThisComputer(store, connection);
                                    toast.success({ message: 'This computer is now a machine of the backend' });
                                })
                            }
                        >
                            Add this computer
                        </Button>
                    )}
                    {!local && (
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
            {pairing && (
                <SettingsLayout.Block className={styles.stack}>
                    <CopyField label="Pairing code" value={pairing.code} />
                    <Expiry expiresAt={pairing.expiresAt} />
                    <CopyField
                        label="Pair command"
                        value={pairCommand(connection.url, pairing.code, '<name>', connection.ca !== null)}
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
