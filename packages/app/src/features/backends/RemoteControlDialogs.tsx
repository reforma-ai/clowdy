import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { CopyButton } from '@clowdy/components/CopyButton';
import { FormField } from '@clowdy/components/FormField';
import { useModalContext, useModalTitleId } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { Laptop, Mobile, Refresh, Server, Terminal } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { useNow } from '../../shared/useNow';
import { CopyField } from '../remote/CopyField';
import { EnvironmentFormFields, SetupGuide, useEnvironmentForm } from '../remote/EnvironmentDialog';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { createControllerPairing, createPairing, enableRemoteControl, redeemControllerPairing } from './backendActions';
import { expiryLabel, isConnected, localPlatform, pairCommand, remotePairCommand } from './backendsView';
import { CloudSignInHero } from './CloudSignInHero';
import styles from './RemoteControlDialogs.module.css';
import { useSignInPending } from './useSignInPending';

import type { BackendControllerPairing, BackendMachineView, BackendPairing } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { RemoteBridge } from '../../bridge/remote';
import type { Backends } from './backendsStore';

const LINUX_INSTALL_COMMAND = 'curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash';

type Step = 'signin' | 'code';
export type ConnectTab = 'desktop' | 'linux' | 'ssh';

function CloudSignInStep({
    store,
    description,
    embedded = false,
    onSignedIn,
}: {
    store: Backends;
    description: string;
    embedded?: boolean;
    onSignedIn: (cloud: BackendConnection) => Promise<void> | void;
}) {
    const titleId = useModalTitleId();
    const cloud = store.activeRemote;
    const isCloud = cloud?.id === CLOUD_BACKEND_CONNECTION_ID;
    const targetId = cloud?.id ?? CLOUD_BACKEND_CONNECTION_ID;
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
            const result = await bridge.signIn({ connectionId: targetId });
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
            titleId={embedded ? undefined : titleId}
            title={
                isCloud || !cloud
                    ? m.desktop_connections_sign_in_to_clowdy_cloud()
                    : m.desktop_connections_sign_in_to_v0({ v0: cloud.name })
            }
            description={description}
            signingIn={signingIn}
            disabled={!bridge || !cloud}
            verificationCode={pending?.connectionId === targetId ? pending.verificationCode : undefined}
            loopback={pending?.connectionId === targetId ? pending.loopback : undefined}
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

function CloudSignInDialogFlow({
    store,
    description,
    onSignedIn,
}: {
    store: Backends;
    description: string;
    onSignedIn?: (cloud: BackendConnection) => Promise<void> | void;
}) {
    const { modal } = useModalContext();

    return (
        <CloudSignInStep
            store={store}
            description={description}
            onSignedIn={async cloud => {
                await onSignedIn?.(cloud);
                modal.cancel();
            }}
        />
    );
}

/** Opens the Clowdy Cloud sign-in dialog and invokes `onSignedIn` once connected, without turning on remote access. */
export function openCloudSignInDialog(props: {
    store: Backends;
    description: string;
    onSignedIn?: (cloud: BackendConnection) => Promise<void> | void;
}): void {
    openFormDialog({
        width: 440,
        layer: 'confirm',
        ariaLabel: m.desktop_connections_sign_in_to_clowdy_cloud(),
        component: <CloudSignInDialogFlow {...props} />,
    });
}

const RemoteControlFlow = observer(function RemoteControlFlow({ store, initialPairing }: RemoteControlDialogProps) {
    const { modal } = useModalContext();
    const cloud = store.activeRemote;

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
    sshBridge?: RemoteBridge;
    initialTab?: ConnectTab;
    onConnected?: (machine: BackendMachineView, connection: BackendConnection) => void;
}

/**
 * Connects this computer to another machine via:
 * - `Desktop`: pairing code through Clowdy Cloud
 * - `Linux server`: curl install + direct pairing through Clowdy Cloud (or manual code)
 * - `SSH`: direct SSH connection + server install
 */
export function openConnectMachineDialog(props: ConnectMachineDialogProps): void {
    openFormDialog({
        width: 480,
        ariaLabel: m.desktop_connections_connect_to_another_machine(),
        component: <ConnectMachineFlow {...props} />,
    });
}

function guideStepWithEmphasis(step: string): ReactNode {
    return step
        .split(/<strong>(.*?)<\/strong>/)
        .map((part, index) => (index % 2 ? <strong key={part}>{part}</strong> : part));
}

const ConnectMachineFlow = observer(function ConnectMachineFlow({
    store,
    sshBridge,
    initialTab,
    onConnected,
}: ConnectMachineDialogProps) {
    const { modal } = useModalContext();
    const formId = useId();
    const cloud = store.activeRemote;
    const hasPairing = Boolean(store.bridge && cloud);
    const hasSsh = Boolean(sshBridge);
    const defaultTab: ConnectTab =
        initialTab && ((initialTab === 'ssh' && hasSsh) || (initialTab !== 'ssh' && hasPairing))
            ? initialTab
            : hasPairing
              ? 'desktop'
              : 'ssh';
    const [activeTab, setActiveTab] = useState<ConnectTab>(defaultTab);
    const [useCodeOnLinux, setUseCodeOnLinux] = useState(false);
    const [code, setCode] = useState('');
    const codeRef = useRef('');
    const [connecting, setConnecting] = useState(false);
    const [failure, setFailure] = useState<string | Error>('');
    const [directPairing, setDirectPairing] = useState<BackendPairing>();
    const [creatingDirect, setCreatingDirect] = useState(false);
    const [directFailure, setDirectFailure] = useState('');
    const [checkingConnection, setCheckingConnection] = useState(false);
    const [checkNotice, setCheckNotice] = useState<{ text: string; isError: boolean }>();
    const autoRequestedRef = useRef(false);
    const knownIdsRef = useRef<Set<string> | undefined>(undefined);
    const connectedRef = useRef(false);
    const checkingRef = useRef(false);
    const linuxCheckGenRef = useRef(0);
    const now = useNow(15_000);
    const sshForm = useEnvironmentForm({ bridge: sshBridge, onDone: () => modal.cancel() });

    const cloudConnected = Boolean(cloud && isConnected(cloud));
    const cloudDirectory = cloud ? store.directories.get(cloud.id) : undefined;
    const cloudMachines = cloudDirectory?.machines ?? [];

    const completeDirectConnection = (added: BackendMachineView, connection: BackendConnection) => {
        if (connectedRef.current) return;
        connectedRef.current = true;
        toast.success({ message: m.desktop_connections_connected_to_v0({ v0: added.name }) });
        onConnected?.(added, connection);
        modal.close(true);
    };

    const generateDirect = async () => {
        if (creatingDirect || !cloud || !isConnected(cloud)) return;
        setCreatingDirect(true);
        setDirectFailure('');
        setCheckNotice(undefined);
        try {
            if (!store.directories.has(cloud.id)) {
                await store.refreshDirectory(cloud);
            }
            const loaded = store.directories.get(cloud.id);
            if (loaded && !knownIdsRef.current) {
                knownIdsRef.current = new Set(loaded.machines.map(item => item.id));
            }
            setDirectPairing(await createPairing(store, cloud));
        } catch (error) {
            setDirectFailure(reasonOf(error));
        } finally {
            setCreatingDirect(false);
        }
    };

    useEffect(() => {
        if (activeTab !== 'linux' || useCodeOnLinux || !cloudConnected) return;
        if (directPairing || creatingDirect || autoRequestedRef.current) return;
        autoRequestedRef.current = true;
        void generateDirect();
    }, [activeTab, useCodeOnLinux, cloudConnected, directPairing, creatingDirect]);

    useEffect(() => {
        if (activeTab !== 'linux' || useCodeOnLinux || !directPairing || !cloud || !isConnected(cloud)) {
            linuxCheckGenRef.current += 1;
            checkingRef.current = false;
            setCheckingConnection(false);
            knownIdsRef.current = undefined;
            return;
        }
        if (!cloudDirectory) return;
        if (!knownIdsRef.current) {
            knownIdsRef.current = new Set(cloudMachines.map(item => item.id));
            return;
        }
        const added = cloudMachines.find(item => !knownIdsRef.current?.has(item.id));
        if (added) completeDirectConnection(added, cloud);
    }, [activeTab, useCodeOnLinux, directPairing, cloud, cloudDirectory, cloudMachines, modal, onConnected]);

    useEffect(() => {
        if (activeTab !== 'linux' || useCodeOnLinux || !directPairing || !cloud || !isConnected(cloud)) {
            return;
        }
        const timer = setInterval(() => {
            if (document.visibilityState !== 'hidden' && !checkingRef.current) {
                void store.refreshDirectory(cloud);
            }
        }, 2500);
        return () => clearInterval(timer);
    }, [activeTab, useCodeOnLinux, directPairing, cloud, store]);

    const checkLinuxConnection = async () => {
        if (!cloud || !isConnected(cloud) || checkingRef.current) return;
        const generation = linuxCheckGenRef.current;
        checkingRef.current = true;
        setCheckingConnection(true);
        setCheckNotice(undefined);
        try {
            if (!knownIdsRef.current && store.directories.has(cloud.id)) {
                knownIdsRef.current = new Set((store.directories.get(cloud.id)?.machines ?? []).map(item => item.id));
            }
            await store.refreshDirectory(cloud);
            if (linuxCheckGenRef.current !== generation) return;
            const latest = store.directories.get(cloud.id);
            if (latest?.error) {
                setCheckNotice({ text: latest.error, isError: true });
                return;
            }
            const added = (latest?.machines ?? []).find(item =>
                knownIdsRef.current ? !knownIdsRef.current.has(item.id) : false
            );
            if (added) completeDirectConnection(added, cloud);
            else setCheckNotice({ text: m.desktop_pairing_guide_not_connected_yet(), isError: false });
        } finally {
            if (linuxCheckGenRef.current === generation) {
                checkingRef.current = false;
                setCheckingConnection(false);
            }
        }
    };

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
        if (activeTab === 'ssh') {
            void sshForm.submit();
            return;
        }
        void submitCode(code);
    };

    const showSshForm = activeTab === 'ssh' && (!hasPairing || cloudConnected);
    const showCodeForm = cloudConnected && (activeTab === 'desktop' || (activeTab === 'linux' && useCodeOnLinux));
    const showLinuxCheck = cloudConnected && activeTab === 'linux' && !useCodeOnLinux;
    const actions: ReactNode = showSshForm ? (
        <>
            <Button variant="bordered" color="secondary" isDisabled={sshForm.isPending} onPress={() => modal.cancel()}>
                {m.common_cancel()}
            </Button>
            <Button type="submit" form={formId} color="contrast" isPending={sshForm.isPending}>
                {m.desktop_connections_connect()}
            </Button>
        </>
    ) : showCodeForm ? (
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
    ) : showLinuxCheck ? (
        <>
            <Button variant="bordered" color="secondary" isDisabled={checkingConnection} onPress={() => modal.cancel()}>
                {m.common_cancel()}
            </Button>
            <Button
                color="contrast"
                isDisabled={!directPairing}
                isPending={checkingConnection}
                onPress={() => void checkLinuxConnection()}
            >
                {m.desktop_pairing_guide_check_connection()}
            </Button>
        </>
    ) : undefined;

    const codeField = (
        <div className={styles.codeSection}>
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
        </div>
    );

    const signInGate = (
        <div className={styles.guideCard}>
            <CloudSignInStep
                store={store}
                embedded
                description={m.desktop_connections_sign_in_to_clowdy_cloud_to_connect_to_your_other_computers()}
                onSignedIn={() => undefined}
            />
        </div>
    );

    return (
        <DialogLayout title={m.desktop_connections_connect_to_another_machine()} actions={actions}>
            <form id={formId} className={styles.form} onSubmit={submit} noValidate>
                {hasPairing && (
                    <ToggleButtonGroup
                        fullWidth
                        size="sm"
                        aria-label={m.desktop_pairing_guide_os()}
                        selectedKeys={[activeTab]}
                        onSelectionChange={keys => {
                            if (keys.has('ssh')) {
                                setActiveTab('ssh');
                                setFailure('');
                                setCheckNotice(undefined);
                            } else if (keys.has('linux')) {
                                setActiveTab('linux');
                                setFailure('');
                                setCheckNotice(undefined);
                            } else if (keys.has('desktop')) {
                                setActiveTab('desktop');
                                setUseCodeOnLinux(false);
                                setFailure('');
                                setCheckNotice(undefined);
                            }
                        }}
                    >
                        <ToggleButtonGroupItem value="desktop">
                            <Laptop />
                            Desktop
                        </ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="linux">
                            <Terminal />
                            {m.desktop_pairing_guide_linux_server()}
                        </ToggleButtonGroupItem>
                        {hasSsh && (
                            <ToggleButtonGroupItem value="ssh">
                                <Server />
                                SSH
                            </ToggleButtonGroupItem>
                        )}
                    </ToggleButtonGroup>
                )}

                {activeTab === 'ssh' ? (
                    <>
                        <Text variant="sm" color="secondary">
                            {m.desktop_pairing_guide_ssh_description()} <SetupGuide />
                        </Text>
                        {showSshForm ? <EnvironmentFormFields form={sshForm} /> : signInGate}
                    </>
                ) : activeTab === 'desktop' ? (
                    <>
                        <Text variant="sm" color="secondary">
                            {m.desktop_pairing_guide_desktop_description()}
                        </Text>
                        {cloudConnected ? (
                            <>
                                <div className={styles.guideCard}>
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
                                </div>
                                {codeField}
                            </>
                        ) : (
                            signInGate
                        )}
                    </>
                ) : (
                    <>
                        <Text variant="sm" color="secondary">
                            {m.desktop_pairing_guide_linux_description()}
                        </Text>
                        {cloudConnected && cloud ? (
                            <>
                                <div className={styles.guideCard}>
                                    <div className={styles.guideBlock}>
                                        <Text variant="sm" weight="medium">
                                            {m.desktop_pairing_guide_linux_step_install()}
                                        </Text>
                                        <CopyField
                                            label={m.desktop_connections_install_server()}
                                            value={LINUX_INSTALL_COMMAND}
                                        />
                                    </div>

                                    {useCodeOnLinux ? (
                                        <>
                                            <div className={styles.guideBlock}>
                                                <Text variant="sm" weight="medium">
                                                    {m.desktop_pairing_guide_linux_step_authorize()}
                                                </Text>
                                                <CopyField
                                                    label={m.desktop_pairing_guide_remote_setup_command()}
                                                    value={`~/.local/bin/${remotePairCommand(cloud.url, {
                                                        pinnedCa: cloud.ca !== null,
                                                    })}`}
                                                />
                                            </div>

                                            <Text variant="sm" weight="medium">
                                                {m.desktop_pairing_guide_linux_step_enter_code()}
                                            </Text>
                                        </>
                                    ) : (
                                        cloud &&
                                        isConnected(cloud) && (
                                            <div className={styles.guideBlock}>
                                                <div className={styles.guideFooter}>
                                                    <Text variant="sm" weight="medium">
                                                        {m.desktop_pairing_guide_linux_step_pair()}
                                                    </Text>
                                                    <Button
                                                        variant="filling"
                                                        color="secondary"
                                                        size="xs"
                                                        isPending={creatingDirect}
                                                        onPress={() => void generateDirect()}
                                                    >
                                                        <Refresh />
                                                        {m.desktop_pairing_guide_regenerate()}
                                                    </Button>
                                                </div>
                                                {directPairing ? (
                                                    <>
                                                        <CopyField
                                                            label={m.desktop_pairing_guide_direct_pair_command()}
                                                            value={`~/.local/bin/${pairCommand(
                                                                cloud.url,
                                                                directPairing.code,
                                                                {
                                                                    pinnedCa: cloud.ca !== null,
                                                                }
                                                            )}`}
                                                        />
                                                        <Text variant="xs" color="secondary" role="status">
                                                            {expiryLabel(directPairing.expiresAt, now)}
                                                        </Text>
                                                    </>
                                                ) : creatingDirect ? (
                                                    <div className={styles.guideLoading}>
                                                        <Spinner size="xs" aria-hidden="true" />
                                                        <Text variant="xs" color="secondary">
                                                            {m.desktop_pairing_guide_preparing_command()}
                                                        </Text>
                                                    </div>
                                                ) : (
                                                    directFailure && (
                                                        <Text variant="xs" color="danger" role="alert">
                                                            {directFailure}
                                                        </Text>
                                                    )
                                                )}
                                            </div>
                                        )
                                    )}
                                </div>

                                {useCodeOnLinux ? (
                                    <>
                                        {codeField}
                                        <Text as="div" variant="sm" color="secondary" className={styles.guideLinkRow}>
                                            <Button
                                                variant="inline"
                                                color="secondary"
                                                className={inlineLink}
                                                onPress={() => {
                                                    setUseCodeOnLinux(false);
                                                    setFailure('');
                                                    setCheckNotice(undefined);
                                                }}
                                            >
                                                {m.desktop_pairing_guide_use_command_instead()}
                                            </Button>
                                        </Text>
                                    </>
                                ) : (
                                    <>
                                        {checkNotice && (
                                            <Text
                                                variant="sm"
                                                color={checkNotice.isError ? 'danger' : 'secondary'}
                                                role={checkNotice.isError ? 'alert' : 'status'}
                                            >
                                                {checkNotice.text}
                                            </Text>
                                        )}

                                        <Text as="div" variant="sm" color="secondary" className={styles.guideLinkRow}>
                                            <Button
                                                variant="inline"
                                                color="secondary"
                                                className={inlineLink}
                                                onPress={() => {
                                                    setUseCodeOnLinux(true);
                                                    setCheckNotice(undefined);
                                                }}
                                            >
                                                {m.desktop_pairing_guide_use_code_instead()}
                                            </Button>
                                        </Text>
                                    </>
                                )}
                            </>
                        ) : (
                            signInGate
                        )}
                    </>
                )}
            </form>
        </DialogLayout>
    );
});
