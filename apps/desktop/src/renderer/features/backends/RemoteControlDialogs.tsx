import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { CopyButton } from '@clowdy/components/CopyButton';
import { FormField } from '@clowdy/components/FormField';
import { useModalContext, useModalTitleId } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { Laptop, Mobile, Refresh } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../shared/backends';
import { useNow } from '../../shared/useNow';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { createControllerPairing, enableRemoteControl, redeemControllerPairing } from './backendActions';
import { expiryLabel, isConnected, localPlatform } from './backendsView';
import { CloudSignInHero } from './CloudSignInHero';
import styles from './RemoteControlDialogs.module.css';
import { useSignInPending } from './useSignInPending';

import type { BackendControllerPairing, BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

type Step = 'signin' | 'code';

function CloudSignInStep({
    store,
    description,
    onSignedIn,
}: {
    store: Backends;
    description: string;
    onSignedIn: (cloud: BackendConnection) => Promise<void> | void;
}) {
    const titleId = useModalTitleId();
    const cloud = store.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const [signingIn, setSigningIn] = useState(false);
    const [failure, setFailure] = useState('');
    const waitingRef = useRef(false);
    const cancelledRef = useRef(false);
    const bridge = store.bridge;
    const pending = useSignInPending(bridge);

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
            if (cancelledRef.current || result.status !== 'connected') return;
            await onSignedIn(result);
        } catch (error) {
            waitingRef.current = false;
            if (!cancelledRef.current) setFailure(reasonOf(error));
        } finally {
            setSigningIn(false);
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

    return (
        <CloudSignInHero
            titleId={titleId}
            title="Sign in to Clowdy Cloud"
            description={description}
            signingIn={signingIn}
            disabled={!bridge || !cloud}
            verificationCode={
                pending?.connectionId === CLOUD_BACKEND_CONNECTION_ID ? pending.verificationCode : undefined
            }
            loopback={pending?.connectionId === CLOUD_BACKEND_CONNECTION_ID ? pending.loopback : undefined}
            failure={failure}
            signInLabel="Sign in with browser"
            onSignIn={() => void startSignIn()}
            onCancelSignIn={() => void cancelSignIn()}
        />
    );
}

export interface RemoteControlDialogProps {
    store: Backends;
    /** Pairing code created by the caller (e.g. when remote access is enabled or reopened). */
    initialPairing?: { machineId: string; pairing: BackendControllerPairing };
}

/**
 * Opens the pairing flow:
 * 1) Sign in to Clowdy Cloud (skipped if already connected)
 * 2) Display the XXXX-XXXX approval code (with phone QR placeholder)
 */
export function openRemoteControlDialog(props: RemoteControlDialogProps): void {
    openFormDialog({
        width: 440,
        ariaLabel: props.initialPairing ? 'Approve on your device' : 'Sign in to Clowdy Cloud',
        component: <RemoteControlFlow {...props} />,
    });
}

const RemoteControlFlow = observer(function RemoteControlFlow({ store, initialPairing }: RemoteControlDialogProps) {
    const { modal } = useModalContext();
    const cloud = store.connectionOf(CLOUD_BACKEND_CONNECTION_ID);

    const [step, setStep] = useState<Step>(() => (initialPairing ? 'code' : 'signin'));
    const [machineId, setMachineId] = useState<string | undefined>(initialPairing?.machineId);
    const [pairing, setPairing] = useState<BackendControllerPairing | undefined>(initialPairing?.pairing);
    const [deviceTab, setDeviceTab] = useState<'computer' | 'phone'>('computer');
    const [refreshing, setRefreshing] = useState(false);
    const [failure, setFailure] = useState('');

    const now = useNow(15_000);
    const computerPhrase = thisComputerInSentence();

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
            <CloudSignInStep
                store={store}
                description={`Sign in to Clowdy Cloud so other devices can connect to ${computerPhrase}`}
                onSignedIn={async result => {
                    const enabled = await enableRemoteControl(store, result);
                    setMachineId(enabled.machineId);
                    setPairing(enabled.pairing);
                    setStep('code');
                }}
            />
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
                                size="md"
                                aria-label="Copy pairing code"
                                tooltip="Copy code"
                            />
                            <Button
                                variant="filling"
                                color="secondary"
                                size="md"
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

export interface ConnectMachineDialogProps {
    store: Backends;
    onConnected?: (machine: BackendMachineView, connection: BackendConnection) => void;
}

/**
 * Connects this computer to another machine via a pairing code:
 * 1) Sign in to Clowdy Cloud (skipped if already connected)
 * 2) Enter the XXXX-XXXX code shown on the remote computer
 */
export function openConnectMachineDialog(props: ConnectMachineDialogProps): void {
    const cloud = props.store.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const signedIn = Boolean(cloud && isConnected(cloud));

    openFormDialog({
        width: 460,
        ariaLabel: signedIn ? 'Connect to another machine' : 'Sign in to Clowdy Cloud',
        component: <ConnectMachineFlow {...props} />,
    });
}

const ConnectMachineFlow = observer(function ConnectMachineFlow({ store, onConnected }: ConnectMachineDialogProps) {
    const { modal } = useModalContext();
    const formId = useId();
    const cloud = store.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const [step, setStep] = useState<Step>(() => (cloud && isConnected(cloud) ? 'code' : 'signin'));
    const [code, setCode] = useState('');
    const codeRef = useRef('');
    const [connecting, setConnecting] = useState(false);
    const [failure, setFailure] = useState('');

    if (step === 'signin') {
        return (
            <CloudSignInStep
                store={store}
                description="Sign in to Clowdy Cloud to connect to your other computers"
                onSignedIn={() => setStep('code')}
            />
        );
    }

    const submitCode = async (rawCode: string): Promise<void> => {
        const trimmed = rawCode.trim();
        if (!cloud || !isConnected(cloud) || trimmed.length < 8 || connecting) return;
        setConnecting(true);
        setFailure('');

        try {
            const machine = await redeemControllerPairing(store, cloud, {
                code: trimmed,
                name: thisComputerName(),
                platform: localPlatform(),
            });
            toast.success({ message: `Connected to ${machine.name}` });
            onConnected?.(machine, cloud);
            modal.close(true);
        } catch (error) {
            setFailure(reasonOf(error));
        } finally {
            setConnecting(false);
        }
    };

    const submit = (event: FormEvent): void => {
        event.preventDefault();
        void submitCode(code);
    };

    const actions: ReactNode = (
        <>
            <Button variant="bordered" color="secondary" isDisabled={connecting} onPress={() => modal.cancel()}>
                Cancel
            </Button>
            <Button
                type="submit"
                form={formId}
                color="contrast"
                isDisabled={code.trim().length < 8}
                isPending={connecting}
            >
                Connect
            </Button>
        </>
    );

    return (
        <DialogLayout
            title="Connect to another machine"
            description="Enter the pairing code shown on the computer you want to connect to"
            actions={actions}
        >
            <form id={formId} className={styles.form} onSubmit={submit}>
                <FormField layout="vertical" isInvalid={Boolean(failure)}>
                    <FormField.Label>Pairing code</FormField.Label>
                    <CodeInput
                        aria-label="Pairing code"
                        mode="alphanumeric"
                        length={8}
                        groupSize={4}
                        value={code}
                        onChange={value => {
                            codeRef.current = value;
                            setCode(value);
                            if (failure) setFailure('');
                        }}
                        onSubmit={() => void submitCode(codeRef.current)}
                        autoFocus
                        isReadOnly={connecting}
                        isInvalid={Boolean(failure)}
                    />
                </FormField>
                {failure && (
                    <Text variant="sm" color="danger" role="alert">
                        {failure}
                    </Text>
                )}
            </form>
        </DialogLayout>
    );
});
