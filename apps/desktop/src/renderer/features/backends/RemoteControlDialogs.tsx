import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { CopyButton } from '@clowdy/components/CopyButton';
import { FormField } from '@clowdy/components/FormField';
import { useModalContext, useModalTitleId } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { GITHUB_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Laptop, Mobile, Refresh, Terminal } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../shared/backends';
import { useNow } from '../../shared/useNow';
import { CopyField } from '../remote/CopyField';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { createControllerPairing, createPairing, enableRemoteControl, redeemControllerPairing } from './backendActions';
import { expiryLabel, isConnected, localPlatform, pairCommand } from './backendsView';
import { CloudSignInHero } from './CloudSignInHero';
import styles from './RemoteControlDialogs.module.css';
import { useSignInPending } from './useSignInPending';

import type { BackendControllerPairing, BackendMachineView, BackendPairing } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

const LINUX_INSTALL_COMMAND = `v=$(curl -fsSL ${GITHUB_URL}/releases/download/ota/manifest.json | sed -n 's/.*\\\\"version\\\\":\\([0-9]*\\),\\\\"minShell\\\\".*/\\1/p') && arch=$(case $(uname -m) in aarch64|arm64) echo arm64;; *) echo x64;; esac) && d=$(mktemp -d) && curl -fsSL "${GITHUB_URL}/releases/download/server-$v/clowdy-server-$v-linux-$arch.tar.gz" | tar -xz -C "$d" && "$d"/clowdy-server-*/install.sh && rm -rf "$d"`;
const LINUX_REMOTE_COMMAND = '~/.local/bin/clowdy-server remote';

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
    const [failure, setFailure] = useState<string | Error>('');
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
            if (!cancelledRef.current) setFailure(error instanceof Error ? error : String(error));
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
            setFailure(error instanceof Error ? error : String(error));
        }
    };

    return (
        <CloudSignInHero
            titleId={titleId}
            title={m.desktop_connections_sign_in_to_clowdy_cloud()}
            description={description}
            signingIn={signingIn}
            disabled={!bridge || !cloud}
            verificationCode={
                pending?.connectionId === CLOUD_BACKEND_CONNECTION_ID ? pending.verificationCode : undefined
            }
            loopback={pending?.connectionId === CLOUD_BACKEND_CONNECTION_ID ? pending.loopback : undefined}
            failure={failure ? reasonOf(failure) : ''}
            signInLabel={m.desktop_connections_sign_in_with_browser()}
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
        ariaLabel: props.initialPairing
            ? m.desktop_connections_pair_a_device()
            : m.desktop_connections_sign_in_to_clowdy_cloud(),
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
    const [failure, setFailure] = useState<string | Error>('');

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
            setFailure(error instanceof Error ? error : String(error));
        } finally {
            setRefreshing(false);
        }
    };

    if (step === 'signin') {
        return (
            <CloudSignInStep
                store={store}
                description={m.desktop_connections_sign_in_to_clowdy_cloud_so_other_devices_can_connect_to_v0({
                    v0: computerPhrase,
                })}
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
            title={m.desktop_connections_pair_a_device()}
            description={m.desktop_connections_enter_this_code_on_another_device_to_control_v0_remotely({
                v0: computerPhrase,
            })}
            actions={
                <Button color="contrast" fullWidth onPress={() => modal.cancel()}>
                    {m.desktop_conversation_done()}
                </Button>
            }
        >
            <ToggleButtonGroup
                fullWidth
                size="sm"
                aria-label={m.desktop_connections_device_type()}
                selectedKeys={[deviceTab]}
                onSelectionChange={keys => {
                    if (keys.has('phone')) setDeviceTab('phone');
                    else if (keys.has('computer')) setDeviceTab('computer');
                }}
            >
                <ToggleButtonGroupItem value="phone">
                    <Mobile />
                    {m.desktop_connections_phone()}
                </ToggleButtonGroupItem>
                <ToggleButtonGroupItem value="computer">
                    <Laptop />
                    {m.desktop_connections_computer()}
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
                                aria-label={m.desktop_connections_copy_pairing_code()}
                                tooltip={m.common_copy_code()}
                            />
                            <Button
                                variant="filling"
                                color="secondary"
                                size="md"
                                iconOnly
                                aria-label={m.desktop_connections_generate_new_pairing_code()}
                                tooltip={m.desktop_connections_new_code()}
                                isPending={refreshing}
                                onPress={() => void refreshCode()}
                            >
                                <Refresh />
                            </Button>
                        </div>
                    </div>
                    <Text variant="sm" color="secondary" role="status">
                        {expiryLabel(pairing.expiresAt, now)}
                    </Text>
                </>
            ) : (
                <div className={styles.phoneCard}>
                    <Mobile size={20} aria-hidden />
                    <Text variant="sm" color="secondary">
                        {m.desktop_connections_qr_pairing_will_appear_here_when_the_mobile_app_is_available()}
                    </Text>
                </div>
            )}

            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure ? reasonOf(failure) : ''}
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
        width: 480,
        ariaLabel: signedIn
            ? m.desktop_connections_connect_to_another_machine()
            : m.desktop_connections_sign_in_to_clowdy_cloud(),
        component: <ConnectMachineFlow {...props} />,
    });
}

function guideStepWithEmphasis(step: string): ReactNode {
    return step
        .split(/<strong>(.*?)<\/strong>/)
        .map((part, index) => (index % 2 ? <strong key={part}>{part}</strong> : part));
}

function PairingCodeGuide({ store, cloud }: { store: Backends; cloud: BackendConnection }) {
    const [open, setOpen] = useState(false);
    const [osTab, setOsTab] = useState<'desktop' | 'linux'>('desktop');
    const [directPairing, setDirectPairing] = useState<BackendPairing>();
    const [creatingDirect, setCreatingDirect] = useState(false);
    const [directFailure, setDirectFailure] = useState('');
    const now = useNow(15_000);

    const generateDirect = async () => {
        if (creatingDirect) return;
        setCreatingDirect(true);
        setDirectFailure('');
        try {
            setDirectPairing(await createPairing(store, cloud));
        } catch (error) {
            setDirectFailure(reasonOf(error));
        } finally {
            setCreatingDirect(false);
        }
    };

    return (
        <div className={styles.guideSection}>
            <Button
                variant="ghost"
                size="sm"
                className={styles.guideToggle}
                aria-expanded={open}
                onPress={() => setOpen(value => !value)}
            >
                {m.desktop_pairing_guide_where_to_get_code()}
                <ChevronDown className={open ? `${styles.chevron} ${styles.chevronOpen}` : styles.chevron} />
            </Button>

            {open && (
                <div className={styles.guideCard}>
                    <ToggleButtonGroup
                        fullWidth
                        size="sm"
                        aria-label={m.desktop_pairing_guide_os()}
                        selectedKeys={[osTab]}
                        onSelectionChange={keys => {
                            if (keys.has('linux')) setOsTab('linux');
                            else if (keys.has('desktop')) setOsTab('desktop');
                        }}
                    >
                        <ToggleButtonGroupItem value="desktop">
                            <Laptop />
                            macOS / Windows
                        </ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="linux">
                            <Terminal />
                            Linux
                        </ToggleButtonGroupItem>
                    </ToggleButtonGroup>

                    {osTab === 'desktop' ? (
                        <ol className={styles.guideSteps}>
                            <li>
                                {guideStepWithEmphasis(
                                    m.desktop_pairing_guide_open_machines({
                                        navigation: `<strong>${m.desktop_workspace_settings()} > ${m.desktop_machines()}</strong>`,
                                    })
                                )}
                            </li>
                            <li>
                                {guideStepWithEmphasis(
                                    m.desktop_pairing_guide_enable_remote_access({
                                        access: `<strong>${m.desktop_connections_remote_access()}</strong>`,
                                        device: `<strong>${m.desktop_connections_this_device()}</strong>`,
                                    })
                                )}
                            </li>
                            <li>
                                {guideStepWithEmphasis(
                                    m.desktop_pairing_guide_show_pairing_code({
                                        action: `<strong>${m.desktop_machine_get_pairing_code()}</strong>`,
                                    })
                                )}
                            </li>
                        </ol>
                    ) : (
                        <>
                            <div className={styles.guideBlock}>
                                <Text variant="sm" weight="medium">
                                    {m.desktop_pairing_guide_install_and_start()}
                                </Text>
                                <CopyField
                                    label={m.desktop_connections_install_server()}
                                    value={LINUX_INSTALL_COMMAND}
                                />
                            </div>

                            <div className={styles.guideBlock}>
                                <Text variant="sm" weight="medium">
                                    {m.desktop_pairing_guide_sign_in_and_print()}
                                </Text>
                                <CopyField
                                    label={m.desktop_pairing_guide_remote_setup_command()}
                                    value={LINUX_REMOTE_COMMAND}
                                />
                                <Text variant="sm" color="secondary">
                                    {m.desktop_pairing_guide_sign_in_link_explanation()}
                                </Text>
                            </div>

                            <div className={styles.guideDivider} />

                            <div className={styles.guideBlock}>
                                <Button
                                    variant="bordered"
                                    color="secondary"
                                    size="sm"
                                    isPending={creatingDirect}
                                    onPress={() => void generateDirect()}
                                >
                                    {directPairing
                                        ? m.desktop_pairing_guide_new_direct_command()
                                        : m.desktop_pairing_guide_connect_directly()}
                                </Button>
                                {directPairing && (
                                    <>
                                        <CopyField
                                            label={m.desktop_pairing_guide_direct_pair_command()}
                                            value={`~/.local/bin/${pairCommand(cloud.url, directPairing.code, {
                                                pinnedCa: cloud.ca !== null,
                                            })}`}
                                        />
                                        <Text variant="sm" color="secondary" role="status">
                                            {m.desktop_pairing_guide_direct_pair_expiry({
                                                expiry: expiryLabel(directPairing.expiresAt, now),
                                            })}
                                        </Text>
                                    </>
                                )}
                                {directFailure && (
                                    <Text variant="sm" color="danger" role="alert">
                                        {directFailure}
                                    </Text>
                                )}
                            </div>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}

const ConnectMachineFlow = observer(function ConnectMachineFlow({ store, onConnected }: ConnectMachineDialogProps) {
    const { modal } = useModalContext();
    const formId = useId();
    const cloud = store.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const [step, setStep] = useState<Step>(() => (cloud && isConnected(cloud) ? 'code' : 'signin'));
    const [code, setCode] = useState('');
    const codeRef = useRef('');
    const [connecting, setConnecting] = useState(false);
    const [failure, setFailure] = useState<string | Error>('');

    if (step === 'signin') {
        return (
            <CloudSignInStep
                store={store}
                description={m.desktop_connections_sign_in_to_clowdy_cloud_to_connect_to_your_other_computers()}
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
            toast.success({ message: m.desktop_connections_connected_to_v0({ v0: machine.name }) });
            onConnected?.(machine, cloud);
            modal.close(true);
        } catch (error) {
            setFailure(error instanceof Error ? error : String(error));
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
                {m.common_cancel()}
            </Button>
            <Button
                type="submit"
                form={formId}
                color="contrast"
                isDisabled={code.trim().length < 8}
                isPending={connecting}
            >
                {m.desktop_connections_connect()}
            </Button>
        </>
    );

    return (
        <DialogLayout
            title={m.desktop_connections_connect_to_another_machine()}
            description={m.desktop_connections_enter_the_pairing_code_shown_on_the_computer_you_want_to_connect_to()}
            actions={actions}
        >
            <form id={formId} className={styles.form} onSubmit={submit}>
                <FormField layout="vertical" isInvalid={Boolean(failure)}>
                    <FormField.Label>{m.desktop_connections_pairing_code()}</FormField.Label>
                    <CodeInput
                        aria-label={m.desktop_connections_pairing_code()}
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
                        {failure ? reasonOf(failure) : ''}
                    </Text>
                )}
                {cloud && isConnected(cloud) && <PairingCodeGuide store={store} cloud={cloud} />}
            </form>
        </DialogLayout>
    );
});
