import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { Laptop, Mobile, Refresh } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../shared/backends';
import { useNow } from '../../shared/useNow';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerInSentence } from '../remote/remoteView';
import { createControllerPairing, enableRemoteControl } from './backendActions';
import { expiryLabel, isConnected } from './backendsView';
import styles from './RemoteControlDialogs.module.css';
import { SignInWaiting } from './SignInWaiting';
import { useSignInPending } from './useSignInPending';

import type { BackendControllerPairing } from '@clowdy/protocol';
import type { Backends } from './backendsStore';

type Step = 'signin' | 'confirm' | 'code';

export interface RemoteControlDialogProps {
    store: Backends;
    /** When already enabled, opens directly on the pairing code view. */
    initialPairing?: { machineId: string; pairing: BackendControllerPairing };
}

/**
 * Opens the "Connect another device" flow:
 * 1) Sign in to Clowdy Cloud (skipped if already connected)
 * 2) Confirm allowing remote devices to control this computer
 * 3) Display the XXXX-XXXX approval code (with phone QR placeholder)
 */
export function openRemoteControlDialog(props: RemoteControlDialogProps): void {
    openFormDialog({
        width: 440,
        ariaLabel: props.initialPairing ? 'Approve on your device' : 'Connect another device',
        component: <RemoteControlFlow {...props} />,
    });
}

const RemoteControlFlow = observer(function RemoteControlFlow({ store, initialPairing }: RemoteControlDialogProps) {
    const { modal } = useModalContext();
    const cloud = store.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const connected = Boolean(cloud && isConnected(cloud));

    const [step, setStep] = useState<Step>(() => (initialPairing ? 'code' : connected ? 'confirm' : 'signin'));
    const [machineId, setMachineId] = useState<string | undefined>(initialPairing?.machineId);
    const [pairing, setPairing] = useState<BackendControllerPairing | undefined>(initialPairing?.pairing);
    const [deviceTab, setDeviceTab] = useState<'computer' | 'phone'>('computer');
    const [signingIn, setSigningIn] = useState(false);
    const [enabling, setEnabling] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [failure, setFailure] = useState('');

    const waitingRef = useRef(false);
    const cancelledRef = useRef(false);
    const bridge = store.bridge;
    const pending = useSignInPending(bridge);
    const now = useNow(15_000);
    const computerPhrase = thisComputerInSentence();

    useEffect(
        () => () => {
            if (waitingRef.current && bridge) void bridge.cancelSignIn().catch(() => undefined);
        },
        [bridge]
    );

    const startSignIn = async () => {
        if (!bridge || signingIn) return;
        cancelledRef.current = false;
        waitingRef.current = true;
        setSigningIn(true);
        setFailure('');

        try {
            const result = await bridge.signIn({ connectionId: CLOUD_BACKEND_CONNECTION_ID });
            waitingRef.current = false;
            setSigningIn(false);
            if (!cancelledRef.current && result.status === 'connected') {
                setStep('confirm');
            }
        } catch (error) {
            waitingRef.current = false;
            setSigningIn(false);
            if (!cancelledRef.current) setFailure(reasonOf(error));
        }
    };

    const cancelSignIn = async () => {
        if (!bridge) return;
        cancelledRef.current = true;
        try {
            await bridge.cancelSignIn();
        } catch (error) {
            setFailure(reasonOf(error));
        }
    };

    const confirmAllow = async () => {
        if (!cloud || !isConnected(cloud) || enabling) return;
        setEnabling(true);
        setFailure('');

        try {
            const enabled = await enableRemoteControl(store, cloud);
            setMachineId(enabled.machineId);
            setPairing(enabled.pairing);
            setStep('code');
        } catch (error) {
            setFailure(reasonOf(error));
        } finally {
            setEnabling(false);
        }
    };

    const refreshCode = async () => {
        if (!cloud || !isConnected(cloud) || !machineId || refreshing) return;
        setRefreshing(true);
        setFailure('');

        try {
            const next = await createControllerPairing(store, cloud, machineId);
            setPairing(next);
        } catch (error) {
            setFailure(reasonOf(error));
        } finally {
            setRefreshing(false);
        }
    };

    if (step === 'signin') {
        return (
            <DialogLayout
                className={styles.form}
                title="Sign in to Clowdy Cloud"
                description={`Sign in to Clowdy Cloud so other devices can connect to ${computerPhrase}`}
                actions={
                    <div className={styles.actions}>
                        {signingIn ? (
                            <Button variant="bordered" color="secondary" onPress={() => void cancelSignIn()}>
                                Cancel sign-in
                            </Button>
                        ) : (
                            <Button variant="bordered" color="secondary" onPress={() => modal.cancel()}>
                                Cancel
                            </Button>
                        )}
                        <Button
                            color="contrast"
                            isPending={signingIn}
                            isDisabled={!bridge || !cloud}
                            onPress={() => void startSignIn()}
                        >
                            Sign in with browser
                        </Button>
                    </div>
                }
            >
                {signingIn && (
                    <SignInWaiting
                        code={
                            pending?.connectionId === CLOUD_BACKEND_CONNECTION_ID ? pending.verificationCode : undefined
                        }
                    />
                )}
                {failure && (
                    <Text variant="sm" color="danger" role="alert">
                        {failure}
                    </Text>
                )}
            </DialogLayout>
        );
    }

    if (step === 'confirm') {
        return (
            <DialogLayout
                className={styles.form}
                title={`Allow devices to control ${computerPhrase}?`}
                description={`Authorized devices will be able to open Spaces, run agents, and access files on ${computerPhrase}`}
                actions={
                    <div className={styles.actions}>
                        <Button
                            variant="bordered"
                            color="secondary"
                            isDisabled={enabling}
                            onPress={() => modal.cancel()}
                        >
                            Cancel
                        </Button>
                        <Button
                            color="contrast"
                            isPending={enabling}
                            isDisabled={!connected}
                            onPress={() => void confirmAllow()}
                        >
                            Allow
                        </Button>
                    </div>
                }
            >
                {failure && (
                    <Text variant="sm" color="danger" role="alert">
                        {failure}
                    </Text>
                )}
            </DialogLayout>
        );
    }

    return (
        <DialogLayout
            className={styles.form}
            title="Approve on your device"
            description={`Enter this code on another device to control ${computerPhrase} remotely`}
            actions={
                <Button color="contrast" fullWidth onPress={() => modal.cancel()}>
                    Done
                </Button>
            }
        >
            <ToggleButtonGroup
                fullWidth
                size="sm"
                aria-label="Device type"
                selectedKeys={[deviceTab]}
                onSelectionChange={keys => {
                    if (keys.has('phone')) setDeviceTab('phone');
                    else if (keys.has('computer')) setDeviceTab('computer');
                }}
            >
                <ToggleButtonGroupItem value="phone">
                    <Mobile />
                    Phone
                </ToggleButtonGroupItem>
                <ToggleButtonGroupItem value="computer">
                    <Laptop />
                    Computer
                </ToggleButtonGroupItem>
            </ToggleButtonGroup>

            {deviceTab === 'computer' && pairing ? (
                <>
                    <div className={styles.codeCard}>
                        <Text as="code" select="all" className={styles.codeText} data-controller-code>
                            {pairing.code}
                        </Text>
                        <div className={styles.codeActions}>
                            <CopyButton
                                value={pairing.code}
                                variant="filling"
                                color="secondary"
                                size="xs"
                                aria-label="Copy pairing code"
                                tooltip="Copy code"
                            />
                            <Button
                                variant="filling"
                                color="secondary"
                                size="xs"
                                iconOnly
                                aria-label="Generate new pairing code"
                                tooltip="New code"
                                isPending={refreshing}
                                onPress={() => void refreshCode()}
                            >
                                <Refresh />
                            </Button>
                        </div>
                    </div>
                    <Text variant="sm" color="secondary" role="status">
                        {`${expiryLabel(pairing.expiresAt, now)}. Enter this code on your other computer to connect.`}
                    </Text>
                </>
            ) : (
                <div className={styles.phoneCard}>
                    <Mobile size={20} aria-hidden />
                    <Text variant="sm" color="secondary">
                        QR pairing will appear here when the mobile app is available
                    </Text>
                </div>
            )}

            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
});
