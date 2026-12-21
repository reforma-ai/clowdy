import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Close, Refresh, Shield } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useNow } from '../../shared/useNow';
import { useRootStore } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerName } from '../remote/remoteView';
import { BackendRequestError } from './backendsStore';
import { isConnected, isThisComputer } from './backendsView';
import styles from './ClientTrustNotice.module.css';
import { describeClientAgent } from './clientDevice';

import type { BackendClientTrustRequest, BackendClientTrustStatus } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

const POLL_MS = 5000;
const MATCH_LENGTH = 3;

type ConfirmationPlacement = 'account' | 'banner' | 'center' | 'dialog';

export function openClientTrustConfirmation(store: Backends, connection: BackendConnection, onConfirmed?: () => void) {
    openFormDialog({
        width: 420,
        ariaLabel: m.web_confirm_this_client(),
        component: <ClientTrustDialog store={store} connection={connection} onConfirmed={onConfirmed} />,
    });
}

function ClientTrustDialog({
    store,
    connection,
    onConfirmed,
}: {
    store: Backends;
    connection: BackendConnection;
    onConfirmed?: () => void;
}) {
    const { modal } = useModalContext();
    const onStatus = useCallback(
        (status: BackendClientTrustStatus) => {
            if (status.trusted) {
                onConfirmed?.();
                modal.close(true);
            }
        },
        [modal, onConfirmed]
    );
    return (
        <DialogLayout title={m.web_confirm_this_client()}>
            <ClientTrustControl
                store={store}
                connection={connection}
                clientName={window.desktop ? thisComputerName() : m.web_browser_client()}
                placement="dialog"
                onStatus={onStatus}
                onCanceled={() => modal.close(false)}
            />
        </DialogLayout>
    );
}

export function MachineAccess({
    store,
    connection,
    children,
}: {
    store: Backends;
    connection: BackendConnection;
    children: (locked: boolean) => ReactNode;
}) {
    const { status, failed, refresh } = useClientTrustStatus(store, connection.id);

    const locked = failed || (status !== null && !status?.trusted);
    const matching = status?.requests.some(
        request => request.clientId === status.id && request.expiresAt > Date.now() && request.numberMatch?.number
    );
    return (
        <>
            {locked && (status || failed) && (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        icon={<Shield aria-hidden />}
                        title={
                            failed
                                ? m.web_couldn_t_check_access_to_your_machines()
                                : m.web_confirm_this_device_to_access_your_machines()
                        }
                        description={failed || matching ? undefined : m.web_find_the_code_on_one_of_your_devices()}
                    >
                        <Button
                            size="sm"
                            color="contrast"
                            onPress={() => {
                                if (failed) void refresh().catch(() => {});
                                else
                                    openClientTrustConfirmation(
                                        store,
                                        connection,
                                        () => void refresh().catch(() => {})
                                    );
                            }}
                        >
                            {failed
                                ? m.common_retry()
                                : matching
                                  ? m.web_review_sign_in()
                                  : m.web_enter_confirmation_code()}
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            )}
            {children(locked)}
        </>
    );
}

export function ClientTrustNotice({
    inAccount = false,
    onStatus,
}: {
    inAccount?: boolean;
    onStatus?: (status: BackendClientTrustStatus) => void;
}) {
    return <ActiveClientTrust placement={inAccount ? 'account' : 'banner'} onStatus={onStatus} />;
}

export function WebClientConfirmation({ fallback }: { fallback?: ReactNode }) {
    return <ActiveClientTrust placement="center" fallback={fallback} />;
}

const ActiveClientTrust = observer(function ActiveClientTrust({
    placement,
    onStatus,
    fallback,
}: {
    placement: ConfirmationPlacement;
    onStatus?: (status: BackendClientTrustStatus) => void;
    fallback?: ReactNode;
}) {
    const root = useRootStore();
    const store = root.backends;
    const connection = store?.activeRemote;
    const user = connection?.user;
    if (!store || !connection || !user || !isConnected(connection)) return null;
    if (placement === 'banner' && root.needsWebClientConfirmation) return null;
    const browser = root.cloudOnly ? describeClientAgent(navigator.userAgent) : undefined;
    const machines = store.directories.get(connection.id)?.machines;
    const machine = machines?.find(item => isThisComputer(item, connection.backendId, store.worker.memberships));
    const clientName = browser
        ? [browser.browser ?? m.web_browser_client(), browser.platform].filter(Boolean).join(', ')
        : (machine?.name ?? thisComputerName());
    const showIncoming =
        placement !== 'banner' ||
        !root.cloudOnly ||
        Boolean(machines?.some(machine => machine.controllerRequired && machine.ownerUserId === user.id));
    return (
        <ClientTrustControl
            key={JSON.stringify([connection.id, connection.url, connection.backendId, user.id])}
            store={store}
            connection={connection}
            clientName={clientName}
            placement={placement}
            showIncoming={showIncoming}
            onStatus={onStatus}
            fallback={fallback}
        />
    );
});

function useClientTrustStatus(store: Backends, connectionId: string) {
    const [status, setStatus] = useState<BackendClientTrustStatus | null>();
    const [failed, setFailed] = useState(false);
    const read = useRef(0);

    const refresh = useCallback(async () => {
        const attempt = ++read.current;
        try {
            const next = await store.request<BackendClientTrustStatus>(connectionId, 'GET', '/v1/client-trust');
            if (attempt === read.current) {
                if (next?.id) setStatus(next);
                setFailed(!next?.id);
            }
        } catch (error) {
            if (attempt === read.current) {
                const unavailable = error instanceof BackendRequestError && error.status === 404;
                if (unavailable) setStatus(null);
                setFailed(!unavailable);
            }
            throw error;
        }
    }, [store, connectionId]);

    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            try {
                if (document.visibilityState === 'visible') await refresh();
            } catch (error) {
                if (error instanceof BackendRequestError && error.status === 404) return;
            }
            if (active) timer = setTimeout(poll, POLL_MS);
        };
        void poll();
        return () => {
            active = false;
            ++read.current;
            clearTimeout(timer);
        };
    }, [refresh]);

    return { status, failed, refresh };
}

function ClientTrustControl({
    store,
    connection,
    clientName,
    placement,
    showIncoming = true,
    onStatus,
    onCanceled,
    fallback,
}: {
    store: Backends;
    connection: BackendConnection;
    clientName: string;
    placement: ConfirmationPlacement;
    showIncoming?: boolean;
    onStatus?: (status: BackendClientTrustStatus) => void;
    onCanceled?: () => void;
    fallback?: ReactNode;
}) {
    const { status, failed, refresh } = useClientTrustStatus(store, connection.id);
    const [requesting, setRequesting] = useState(false);
    const [error, setError] = useState('');
    const [hidden, setHidden] = useState<string[]>([]);
    const [dismissed, setDismissed] = useState(false);
    const prompted = useRef(false);
    const connectionId = connection.id;
    const floating = placement === 'banner';
    const centered = placement === 'center';
    const trusted = status?.trusted;

    useEffect(() => {
        if (status) onStatus?.(status);
    }, [onStatus, status]);

    // While the centered card owns the screen, retry the directory read on each successful trusted status until a workspace opens.
    const confirmed = trusted && (centered ? status : floating);
    useEffect(() => {
        if (confirmed) void store.refreshDirectory(connection);
    }, [confirmed, connection, store]);

    const pending = status?.requests.find(request => request.clientId === status.id && request.expiresAt > Date.now());
    const next = trusted
        ? status.requests
              .filter(request => request.expiresAt > Date.now() && !hidden.includes(request.id))
              .sort((a, b) => a.expiresAt - b.expiresAt)[0]
        : undefined;

    const requestCode = useCallback(
        async (numberMatch: boolean) => {
            setError('');
            setRequesting(true);
            try {
                await store.request(connectionId, 'POST', '/v1/client-trust/request', {
                    name: clientName,
                    numberMatch,
                });
                await refresh();
            } catch (error) {
                setError(reasonOf(error));
            } finally {
                setRequesting(false);
            }
        },
        [store, connectionId, clientName, refresh]
    );

    useEffect(() => {
        if ((!floating && !centered) || !showIncoming || !status || status.trusted || prompted.current) return;
        prompted.current = true;
        if (!pending) void requestCode(true);
    }, [centered, floating, pending, requestCode, showIncoming, status]);

    if (centered && status === null && fallback !== undefined) return fallback;

    const label = trusted && !centered ? m.web_new_clowdy_sign_in() : m.web_confirm_this_client();
    const hide = (id: string) => setHidden(current => [...current, id]);

    let content: ReactNode;
    if (centered && (!status || trusted)) {
        content =
            failed || status === null ? (
                <div className={styles.form}>
                    <Text color="inherit" className={styles.hint} variant="sm">
                        {m.web_couldn_t_check_access_to_your_machines()}
                    </Text>
                    <Button size="sm" className={styles.primaryAction} onPress={() => void refresh().catch(() => {})}>
                        {m.common_retry()}
                    </Button>
                </div>
            ) : (
                <div className={styles.loading} role="status">
                    <Spinner size="sm" aria-hidden />
                    <Text color="inherit">{trusted ? m.web_opening_your_machines() : m.common_loading()}</Text>
                </div>
            );
    } else if (trusted && next) {
        content = (
            <ApprovalRequest
                key={next.id}
                store={store}
                connectionId={connectionId}
                request={next}
                onApproved={() => {
                    hide(next.id);
                    void refresh().catch(() => {});
                }}
            />
        );
    } else if (status && !trusted && showIncoming && !dismissed) {
        const showNumber = Boolean(pending?.numberMatch?.number);
        content = (
            <div className={styles.form}>
                <Text color="inherit" className={styles.hint} variant="sm">
                    {showNumber
                        ? m.web_enter_this_number_on_your_trusted_device()
                        : m.web_use_code_from_trusted_client()}
                </Text>
                {pending ? (
                    <ConfirmClient
                        key={pending.id}
                        store={store}
                        connectionId={connectionId}
                        clientId={status.id}
                        request={pending}
                        onUseCode={() => requestCode(false)}
                        onConfirmed={() => {
                            if (placement === 'account' || placement === 'dialog') {
                                void store.refreshDirectory(connection);
                            }
                            void refresh().catch(() => {});
                        }}
                        onCanceled={() => {
                            if (floating) setDismissed(true);
                            if (onCanceled) onCanceled();
                            else void refresh().catch(() => {});
                        }}
                    />
                ) : (
                    <Button
                        size="sm"
                        className={styles.primaryAction}
                        isPending={requesting}
                        onPress={() => void requestCode(true)}
                    >
                        {m.web_request_confirmation_code()}
                    </Button>
                )}
                {error && (
                    <Text role="alert" color="inherit">
                        {error}
                    </Text>
                )}
            </div>
        );
    } else {
        return null;
    }

    if (placement === 'account') return <SettingsLayout.Section title={label}>{content}</SettingsLayout.Section>;
    if (placement === 'dialog') return content;

    return (
        <section aria-label={label} className={`${styles.panel} ${floating ? styles.floating : styles.centered}`}>
            <div className={styles.header}>
                <div className={styles.icon}>
                    <Shield aria-hidden />
                </div>
                <Text as="h2" variant="md" weight="medium" color="inherit" className={styles.label}>
                    {label}
                </Text>
                {floating && (
                    <Button
                        size="sm"
                        variant="filling"
                        color="inherit"
                        className={styles.secondaryAction}
                        iconOnly
                        aria-label={trusted ? m.web_hide_sign_in() : m.common_close()}
                        onPress={() => {
                            if (next) hide(next.id);
                            else setDismissed(true);
                        }}
                    >
                        <Close aria-hidden />
                    </Button>
                )}
            </div>
            {content}
        </section>
    );
}

function ApprovalRequest({
    store,
    connectionId,
    request,
    onApproved,
}: {
    store: Backends;
    connectionId: string;
    request: BackendClientTrustRequest;
    onApproved: () => void;
}) {
    const [issued, setIssued] = useState<{ code: string; expiresAt: number }>();
    const [number, setNumber] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const now = useNow(1000);
    const code = issued && issued.expiresAt > now ? issued.code : undefined;

    const reveal = async () => {
        setPending(true);
        setError('');
        try {
            const result = await store.request<{ code: string; expiresAt: number }>(
                connectionId,
                'POST',
                '/v1/client-trust/code',
                { requestId: request.id }
            );
            setIssued(result);
        } catch (error) {
            setError(reasonOf(error));
        } finally {
            setPending(false);
        }
    };

    const approve = async () => {
        if (number.length !== MATCH_LENGTH || pending) return;
        setPending(true);
        setError('');
        try {
            await store.request(connectionId, 'POST', '/v1/client-trust/approve', { requestId: request.id, number });
            onApproved();
        } catch (error) {
            setError(reasonOf(error));
        } finally {
            setPending(false);
        }
    };

    return (
        <div className={styles.form}>
            <Text variant="sm" weight="medium" color="inherit" truncate>
                {request.name}
            </Text>
            {request.numberMatch ? (
                <form
                    className={styles.form}
                    onSubmit={event => {
                        event.preventDefault();
                        void approve();
                    }}
                >
                    <Text color="inherit" className={styles.hint} variant="sm">
                        {m.web_enter_the_number_from_the_new_device()}
                    </Text>
                    <div className={styles.numberActions}>
                        <CodeInput
                            size="md"
                            mode="numeric"
                            length={MATCH_LENGTH}
                            aria-label={m.web_confirmation_number()}
                            value={number}
                            onChange={setNumber}
                            isReadOnly={pending}
                        />
                        <Button
                            type="submit"
                            className={styles.primaryAction}
                            color="contrast"
                            size="sm"
                            isPending={pending}
                            isDisabled={number.length !== MATCH_LENGTH}
                        >
                            {m.common_confirm()}
                        </Button>
                    </div>
                </form>
            ) : (
                <div className={styles.actions}>
                    {code && (
                        <Button
                            variant="filling"
                            size="sm"
                            className={styles.secondaryAction}
                            iconOnly
                            aria-label={m.desktop_connections_new_code()}
                            tooltip={m.desktop_connections_new_code()}
                            isPending={pending}
                            onPress={() => void reveal()}
                        >
                            <Refresh aria-hidden />
                        </Button>
                    )}
                    <Button
                        variant="filled"
                        size="sm"
                        className={styles.primaryAction}
                        tooltip={m.common_copy()}
                        tooltipDisabled={!code}
                        isPending={!code && pending}
                        isDisabled={Boolean(code && pending)}
                        onPress={() => {
                            if (code && issued && issued.expiresAt > Date.now()) {
                                copyWithFeedback(code, () => toast.success({ message: m.common_copied() }));
                            } else {
                                void reveal();
                            }
                        }}
                    >
                        {code ?? m.web_show_confirmation_code()}
                    </Button>
                </div>
            )}
            {error && (
                <Text role="alert" color="inherit">
                    {error}
                </Text>
            )}
        </div>
    );
}

function ConfirmClient({
    store,
    connectionId,
    clientId,
    request,
    onUseCode,
    onConfirmed,
    onCanceled,
}: {
    store: Backends;
    connectionId: string;
    clientId: string;
    request: BackendClientTrustRequest;
    onUseCode: () => Promise<void>;
    onConfirmed: () => void;
    onCanceled: () => void;
}) {
    const [code, setCode] = useState('');
    const [action, setAction] = useState<'confirm' | 'recovery' | 'cancel' | 'useCode'>();
    const [emailSent, setEmailSent] = useState(false);
    const [error, setError] = useState('');
    const number = request.numberMatch?.number;

    const send = async (next: 'confirm' | 'recovery' | 'cancel' | 'useCode') => {
        if (action) return;
        setAction(next);
        setError('');
        try {
            if (next === 'cancel') {
                await store.request(connectionId, 'DELETE', `/v1/client-trust/${encodeURIComponent(clientId)}`);
                onCanceled();
                return;
            }
            if (next === 'useCode') {
                await onUseCode();
                return;
            }
            await store.request(connectionId, 'POST', `/v1/client-trust/${next}`, {
                requestId: request.id,
                ...(next === 'confirm' && { code }),
            });
            if (next === 'confirm') onConfirmed();
            else setEmailSent(true);
        } catch (error) {
            setError(reasonOf(error));
        } finally {
            setAction(undefined);
        }
    };

    return (
        <form
            className={styles.form}
            onSubmit={event => {
                event.preventDefault();
                if (!number && code.length === 8) void send('confirm');
            }}
        >
            {number ? (
                <Text
                    as="code"
                    variant="heading-1"
                    color="inherit"
                    select="all"
                    align="center"
                    className={styles.number}
                    aria-label={m.web_confirmation_number()}
                >
                    {number}
                </Text>
            ) : (
                <CodeInput
                    mode="alphanumeric"
                    size="md"
                    length={8}
                    groupSize={4}
                    aria-label={m.web_enter_confirmation_code()}
                    value={code}
                    onChange={setCode}
                    isReadOnly={Boolean(action)}
                />
            )}
            {error && (
                <Text role="alert" color="inherit">
                    {error}
                </Text>
            )}
            {emailSent && (
                <Text role="status" color="inherit">
                    {m.web_confirmation_code_sent_by_email()}
                </Text>
            )}
            <div className={styles.actions}>
                <Button
                    variant="ghost"
                    size="sm"
                    className={styles.secondaryAction}
                    isPending={action === 'cancel'}
                    isDisabled={Boolean(action && action !== 'cancel')}
                    onPress={() => void send('cancel')}
                >
                    {m.common_cancel()}
                </Button>
                {number ? (
                    <Button
                        variant="ghost"
                        size="sm"
                        className={styles.secondaryAction}
                        isPending={action === 'useCode'}
                        isDisabled={Boolean(action && action !== 'useCode')}
                        onPress={() => void send('useCode')}
                    >
                        {m.web_use_a_code_instead()}
                    </Button>
                ) : (
                    <>
                        <Button
                            variant="ghost"
                            size="sm"
                            className={styles.secondaryAction}
                            isPending={action === 'recovery'}
                            isDisabled={Boolean(action && action !== 'recovery')}
                            onPress={() => void send('recovery')}
                        >
                            {m.web_send_code_to_verified_email()}
                        </Button>
                        <Button
                            type="submit"
                            size="sm"
                            color="contrast"
                            className={styles.primaryAction}
                            isPending={action === 'confirm'}
                            isDisabled={code.length !== 8 || Boolean(action && action !== 'confirm')}
                        >
                            {m.common_confirm()}
                        </Button>
                    </>
                )}
            </div>
        </form>
    );
}
