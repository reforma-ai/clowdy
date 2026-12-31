import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { FormField } from '@clowdy/components/FormField';
import { useModalContext, useModalTitleId } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { Laptop, Refresh, Server, Terminal } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { useNow } from '../../shared/useNow';
import { useUpdateStatus } from '../../shared/useUpdateStatus';
import { devicePreferences } from '../../stores/devicePreferences';
import { CopyField, PendingCopyField } from '../remote/CopyField';
import { EnvironmentFormFields, SetupGuide, useEnvironmentForm } from '../remote/EnvironmentDialog';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerName } from '../remote/remoteView';
import { createPairing, redeemControllerPairing } from './backendActions';
import { BackendRequestError } from './backendsStore';
import { expiryLabel, isConnected, localPlatform, pairCommand, remotePairCommand } from './backendsView';
import { CloudSignInHero } from './CloudSignInHero';
import styles from './RemoteControlDialogs.module.css';
import { signInServerName } from './SignInWaiting';
import { useSignInPending } from './useSignInPending';

import type { BackendMachineView, BackendPairing } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { RemoteBridge } from '../../bridge/remote';
import type { Backends } from './backendsStore';

export type ConnectTab = 'desktop' | 'linux' | 'ssh';

function CloudSignInStep({
    store,
    connectionId,
    description,
    embedded = false,
    onSignedIn,
}: {
    store: Backends;
    connectionId?: string;
    description: string;
    embedded?: boolean;
    onSignedIn: (cloud: BackendConnection) => Promise<void> | void;
}) {
    const titleId = useModalTitleId();
    const cloud = connectionId ? store.connectionOf(connectionId) : store.activeRemote;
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

    const matchingPending = pending?.connectionId === targetId ? pending : null;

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
            verificationCode={matchingPending?.verificationCode}
            authorizeUrl={matchingPending?.authorizeUrl}
            serverName={matchingPending ? signInServerName(store.connections, matchingPending) : undefined}
            loopback={matchingPending?.loopback}
            failure={failure ? reasonOf(failure) : ''}
            signInLabel={m.desktop_connections_sign_in_with_browser()}
            onSignIn={() => void startSignIn()}
            onCancelSignIn={() => void cancelSignIn()}
        />
    );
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

export interface ConnectMachineDialogProps {
    store: Backends;
    connectionId?: string;
    sshBridge?: RemoteBridge;
    sshOnly?: boolean;
    initialTab?: ConnectTab;
    closeWhenDeviceEnrolled?: boolean;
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

function newlyEnrolledLinuxMachine(
    machines: BackendMachineView[],
    knownDevices: Map<string, boolean | undefined> | undefined,
    ownerId: string | undefined,
    requiresRemoteAccess: boolean
): BackendMachineView | undefined {
    if (!knownDevices || !ownerId) return;
    const candidates = machines.filter(
        machine =>
            machine.platform === 'linux' &&
            machine.ownerUserId === ownerId &&
            (!requiresRemoteAccess || machine.controllerRequired !== false) &&
            (!knownDevices.has(machine.id) ||
                (requiresRemoteAccess && knownDevices.get(machine.id) === false && machine.controllerRequired === true))
    );
    if (candidates.length === 1) return candidates[0];
}

/** Between reads of what the backend supports, while they fail. */
const TRUST_RETRY_MS = 5000;

const ConnectMachineFlow = observer(function ConnectMachineFlow({
    store,
    connectionId,
    sshBridge,
    sshOnly,
    initialTab,
    closeWhenDeviceEnrolled,
    onConnected,
}: ConnectMachineDialogProps) {
    const { modal } = useModalContext();
    const formId = useId();
    const cloud = connectionId ? store.connectionOf(connectionId) : store.activeRemote;
    const hasPairing = !sshOnly && Boolean(store.bridge && cloud);
    const hasSsh = Boolean(sshBridge);
    const defaultTab: ConnectTab =
        initialTab && ((initialTab === 'ssh' && hasSsh) || (initialTab !== 'ssh' && hasPairing))
            ? initialTab
            : hasPairing
              ? 'desktop'
              : 'ssh';
    const [activeTab, setActiveTab] = useState<ConnectTab>(defaultTab);
    const update = useUpdateStatus();
    // The web app has no channel of its own: a new server starts on the account's.
    const releaseChannel = update?.channel ?? devicePreferences.values.releaseChannel;
    const [wantsLegacyCodeOnLinux, setUseCodeOnLinux] = useState(false);
    const [trustBackend, setTrustBackend] = useState<{ key: string; supported: boolean }>();
    const [trustRefusal, setTrustRefusal] = useState<{ key: string; reason: string }>();
    const [trustAttempt, setTrustAttempt] = useState(0);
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
    const knownLinuxDevices = useRef<Map<string, boolean | undefined> | undefined>(undefined);
    const desktopEnrollmentRef = useRef<{ key: string; eligibleIds: Set<string> } | undefined>(undefined);
    const connectedRef = useRef(false);
    const checkingRef = useRef(false);
    const linuxCheckGenRef = useRef(0);
    const now = useNow(15_000);
    const sshForm = useEnvironmentForm({ bridge: sshBridge, onDone: () => modal.cancel() });

    const cloudConnected = Boolean(cloud && isConnected(cloud));
    const cloudId = cloud?.id;
    const cloudUserId = cloud?.user?.id;
    const trustKey = JSON.stringify([cloudId, cloud?.url, cloud?.backendId, cloudUserId]);
    const trustSupported = trustBackend?.key === trustKey ? trustBackend.supported : undefined;
    const useCodeOnLinux = wantsLegacyCodeOnLinux && trustSupported === false;
    const cloudDirectory = cloud ? store.directories.get(cloud.id) : undefined;
    const cloudMachines = cloudDirectory?.machines ?? [];
    const trustFailure = trustSupported === undefined && trustRefusal?.key === trustKey ? trustRefusal.reason : '';
    /** Why there is no command to pair with: it needs the code and what the backend supports. */
    const linuxFailure = directFailure || trustFailure;

    useEffect(() => {
        if (!cloudConnected || !cloudId) return;
        let active = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        void store
            .request(cloudId, 'GET', '/v1/client-trust')
            .then(() => {
                if (active) setTrustBackend({ key: trustKey, supported: true });
            })
            .catch(error => {
                if (!active) return;
                if (error instanceof BackendRequestError && error.status === 404) {
                    setTrustBackend({ key: trustKey, supported: false });
                } else {
                    setTrustRefusal({ key: trustKey, reason: reasonOf(error) });
                    timer = setTimeout(() => setTrustAttempt(attempt => attempt + 1), TRUST_RETRY_MS);
                }
            });
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [store, cloudConnected, cloudId, trustKey, trustAttempt]);

    useEffect(() => {
        if (
            !closeWhenDeviceEnrolled ||
            !cloudConnected ||
            !cloudUserId ||
            !cloudDirectory ||
            cloudDirectory.machinesError
        )
            return;
        const eligible = cloudDirectory.machines.filter(
            machine => machine.ownerUserId === cloudUserId && machine.controllerRequired
        );
        const baseline = desktopEnrollmentRef.current;
        if (!baseline || baseline.key !== trustKey || activeTab !== 'desktop') {
            desktopEnrollmentRef.current = { key: trustKey, eligibleIds: new Set(eligible.map(machine => machine.id)) };
        } else if (trustSupported === true && eligible.some(machine => !baseline.eligibleIds.has(machine.id))) {
            modal.cancel();
        }
    }, [
        activeTab,
        closeWhenDeviceEnrolled,
        cloudConnected,
        cloudDirectory,
        cloudUserId,
        modal,
        trustKey,
        trustSupported,
    ]);

    const completeDirectEnrollment = (added: BackendMachineView, connection: BackendConnection) => {
        const current = store.connectionOf(connection.id);
        if (
            connectedRef.current ||
            !current ||
            !isConnected(current) ||
            current.backendId !== connection.backendId ||
            current.url !== connection.url ||
            current.user?.id !== added.ownerUserId
        )
            return;
        connectedRef.current = true;
        if (added.online && added.workspace?.access === 'owner') onConnected?.(added, current);
        modal.close(true);
    };

    const rememberLinuxMachines = (machines: BackendMachineView[]) => {
        knownLinuxDevices.current ??= new Map(machines.map(machine => [machine.id, machine.controllerRequired]));
    };

    const generateDirect = async () => {
        if (creatingDirect || !cloud || !isConnected(cloud)) return;
        setCreatingDirect(true);
        setDirectFailure('');
        setCheckNotice(undefined);
        try {
            if (store.directories.get(cloud.id)?.cached !== undefined || !store.directories.has(cloud.id)) {
                await store.refreshDirectory(cloud);
            }
            const loaded = store.directories.get(cloud.id);
            if (loaded) rememberLinuxMachines(loaded.machines);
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
            knownLinuxDevices.current = undefined;
            return;
        }
        if (!cloudDirectory || cloudDirectory.machinesError) return;
        if (!knownLinuxDevices.current) {
            rememberLinuxMachines(cloudMachines);
            return;
        }
        const added = newlyEnrolledLinuxMachine(
            cloudMachines,
            knownLinuxDevices.current,
            cloud.user?.id,
            trustSupported === true
        );
        if (added) completeDirectEnrollment(added, cloud);
    }, [
        activeTab,
        useCodeOnLinux,
        directPairing,
        cloud,
        cloudDirectory,
        cloudMachines,
        modal,
        onConnected,
        trustSupported,
    ]);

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
            const directory = store.directories.get(cloud.id);
            if (directory) rememberLinuxMachines(directory.machines);
            await store.refreshDirectory(cloud);
            if (linuxCheckGenRef.current !== generation) return;
            const latest = store.directories.get(cloud.id);
            if (latest?.error) {
                setCheckNotice({ text: latest.error, isError: true });
                return;
            }
            const added = newlyEnrolledLinuxMachine(
                latest?.machines ?? [],
                knownLinuxDevices.current,
                cloud.user?.id,
                trustSupported === true
            );
            if (added) completeDirectEnrollment(added, cloud);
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
        if (trustSupported !== false || !cloud || !isConnected(cloud) || trimmed.length < 8 || connecting) return;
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
    const showCodeForm =
        cloudConnected &&
        trustSupported === false &&
        (activeTab === 'desktop' || (activeTab === 'linux' && useCodeOnLinux));
    const showLinuxCheck = cloudConnected && activeTab === 'linux' && !useCodeOnLinux;
    const actions: ReactNode = showSshForm ? (
        <Button type="submit" form={formId} color="contrast" fullWidth isPending={sshForm.isPending}>
            {m.desktop_connections_connect()}
        </Button>
    ) : showCodeForm ? (
        <Button
            type="submit"
            form={formId}
            color="contrast"
            fullWidth
            isDisabled={code.trim().length < 8}
            isPending={connecting}
        >
            {m.desktop_connections_connect()}
        </Button>
    ) : showLinuxCheck ? (
        <Button
            color="contrast"
            fullWidth
            isDisabled={!directPairing}
            isPending={checkingConnection}
            onPress={() => void checkLinuxConnection()}
        >
            {m.desktop_pairing_guide_check_connection()}
        </Button>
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
                connectionId={connectionId}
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
                                        {trustSupported === false ? (
                                            <li>{m.web_pairing_code_from_previous_version()}</li>
                                        ) : (
                                            <li>{m.web_remote_machine_appears_in_account()}</li>
                                        )}
                                    </ol>
                                </div>
                                {showCodeForm && codeField}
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
                                        {update === undefined ? (
                                            <PendingCopyField
                                                label={m.desktop_connections_install_server()}
                                                status={m.desktop_pairing_guide_preparing_command()}
                                            />
                                        ) : update === null && window.desktop?.setReleaseChannel ? (
                                            <Text variant="sm" color="secondary">
                                                {m.desktop_connections_could_not_read_release_channel()}
                                            </Text>
                                        ) : (
                                            <CopyField
                                                label={m.desktop_connections_install_server()}
                                                value={`curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash${releaseChannel === 'dev' ? ' -s -- --channel dev' : ''}`}
                                            />
                                        )}
                                        <Text variant="sm" color="secondary">
                                            {m.desktop_connections_regular_user_recommended()}
                                        </Text>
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
                                                        size="xs"
                                                        // The first command shows its own progress in its field.
                                                        isPending={creatingDirect && directPairing !== undefined}
                                                        isDisabled={!directPairing && !linuxFailure}
                                                        onPress={() => {
                                                            if (trustSupported === undefined) {
                                                                setTrustRefusal(undefined);
                                                                setTrustAttempt(attempt => attempt + 1);
                                                                // The code is there: only the check is missing.
                                                                if (directPairing) return;
                                                            }
                                                            void generateDirect();
                                                        }}
                                                    >
                                                        <Refresh />
                                                        {m.desktop_pairing_guide_regenerate()}
                                                    </Button>
                                                </div>
                                                {directPairing && trustSupported !== undefined ? (
                                                    <>
                                                        <CopyField
                                                            label={m.desktop_pairing_guide_direct_pair_command()}
                                                            value={`~/.local/bin/${pairCommand(
                                                                cloud.url,
                                                                directPairing.code,
                                                                {
                                                                    pinnedCa: cloud.ca !== null,
                                                                    remoteAccess: trustSupported,
                                                                }
                                                            )}`}
                                                        />
                                                        <Text variant="xs" color="secondary" role="status">
                                                            {expiryLabel(directPairing.expiresAt, now)}
                                                        </Text>
                                                        {directFailure && (
                                                            <Text variant="xs" color="danger" role="alert">
                                                                {directFailure}
                                                            </Text>
                                                        )}
                                                    </>
                                                ) : linuxFailure && !creatingDirect ? (
                                                    <Text variant="xs" color="danger" role="alert">
                                                        {linuxFailure}
                                                    </Text>
                                                ) : (
                                                    <PendingCopyField
                                                        label={m.desktop_pairing_guide_direct_pair_command()}
                                                        status={m.desktop_pairing_guide_preparing_command()}
                                                    />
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

                                        {trustSupported === false && (
                                            <Text
                                                as="div"
                                                variant="sm"
                                                color="secondary"
                                                className={styles.guideLinkRow}
                                            >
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
                                        )}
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
