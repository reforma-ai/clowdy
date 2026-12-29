import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Close, Mail, Refresh, Shield } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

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
const CODE_LENGTH = 8;
const EMAIL_RESEND_DELAY_MS = 60_000;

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
        <ClientTrustControl
            store={store}
            connection={connection}
            clientName={window.desktop ? thisComputerName() : m.web_browser_client()}
            placement="dialog"
            onStatus={onStatus}
            onCanceled={() => modal.close(false)}
        />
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

    // One read that failed does not take back a confirmation: the backend itself guards the machines.
    const locked = !status?.trusted && (failed || status !== null);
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

const clientTrustCache = new WeakMap<Backends, Map<string, BackendClientTrustStatus | null>>();

function trustCacheKey(store: Backends, connectionId: string): string | undefined {
    const connection = store.connectionOf(connectionId);
    if (!connection) return undefined;
    return `${connection.id}\0${connection.url}\0${connection.backendId ?? ''}\0${connection.user?.id ?? ''}`;
}

function writeTrustCache(store: Backends, key: string | undefined, value: BackendClientTrustStatus | null) {
    if (!key) return;
    let map = clientTrustCache.get(store);
    if (!map) {
        map = new Map();
        clientTrustCache.set(store, map);
    }
    map.set(key, value);
}

function useClientTrustStatus(store: Backends, connectionId: string) {
    const key = trustCacheKey(store, connectionId);
    const [status, setStatus] = useState<BackendClientTrustStatus | null | undefined>(() =>
        key && store.directories.has(connectionId) ? clientTrustCache.get(store)?.get(key) : undefined
    );
    const [failed, setFailed] = useState(false);
    const read = useRef(0);

    const refresh = useCallback(async () => {
        const attempt = ++read.current;
        const activeKey = trustCacheKey(store, connectionId);
        try {
            const next = await store.request<BackendClientTrustStatus>(connectionId, 'GET', '/v1/client-trust');
            if (attempt === read.current) {
                if (next?.id) {
                    writeTrustCache(store, activeKey, next);
                    setStatus(next);
                }
                setFailed(!next?.id);
            }
        } catch (error) {
            if (attempt === read.current) {
                const unavailable = error instanceof BackendRequestError && error.status === 404;
                if (unavailable) {
                    writeTrustCache(store, activeKey, null);
                    setStatus(null);
                }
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
    // By id: each change event of the connections brings a new object for the same connection, and a read may cause such an event.
    const confirmed = trusted && (centered ? status : floating);
    useEffect(() => {
        const current = confirmed ? store.connectionOf(connectionId) : undefined;
        if (current) void store.refreshDirectory(current);
    }, [confirmed, connectionId, store]);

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

    const hide = (id: string) => setHidden(current => [...current, id]);
    const onDismiss = floating ? () => setDismissed(true) : undefined;

    if ((centered && trusted) || (!status && (centered || placement === 'dialog'))) {
        return (
            <TrustCard placement={placement} title={m.web_confirm_this_client()}>
                {failed || status === null ? (
                    <div className={styles.form}>
                        <Text color="secondary" variant="sm">
                            {m.web_couldn_t_check_access_to_your_machines()}
                        </Text>
                        <div className={styles.actions}>
                            <Button size="sm" color="contrast" onPress={() => void refresh().catch(() => {})}>
                                {m.common_retry()}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className={styles.loading} role="status">
                        <Spinner size="sm" aria-hidden />
                        <Text color="secondary">{trusted ? m.web_opening_your_machines() : m.common_loading()}</Text>
                    </div>
                )}
            </TrustCard>
        );
    }

    if (trusted && next) {
        return (
            <ApprovalRequest
                key={next.id}
                store={store}
                connectionId={connectionId}
                placement={placement}
                request={next}
                onDismiss={floating ? () => hide(next.id) : undefined}
                onApproved={() => {
                    hide(next.id);
                    void refresh().catch(() => {});
                }}
            />
        );
    }

    if (!status || trusted || !showIncoming || dismissed) return null;

    if (pending) {
        return (
            <ConfirmClient
                key={pending.id}
                store={store}
                connectionId={connectionId}
                clientId={status.id}
                placement={placement}
                request={pending}
                requestError={error}
                onDismiss={onDismiss}
                onUseCode={() => requestCode(false)}
                onConfirmed={() => {
                    if (placement === 'account' || placement === 'dialog') {
                        void store.refreshDirectory(connection);
                    }
                    void refresh().catch(() => {});
                }}
                onCanceled={() => {
                    onDismiss?.();
                    if (onCanceled) onCanceled();
                    else void refresh().catch(() => {});
                }}
            />
        );
    }

    return (
        <TrustCard placement={placement} title={m.web_confirm_this_client()} onDismiss={onDismiss}>
            {error && <Text role="alert">{error}</Text>}
            <div className={styles.actions}>
                <Button size="md" color="contrast" isPending={requesting} onPress={() => void requestCode(true)}>
                    {m.web_request_confirmation_code()}
                </Button>
            </div>
        </TrustCard>
    );
}

function TrustCard({
    placement,
    title,
    email,
    device,
    headerAction,
    onDismiss,
    dismissLabel = m.common_close(),
    children,
}: {
    placement: ConfirmationPlacement;
    title: string;
    email?: boolean;
    device?: string;
    headerAction?: ReactNode;
    onDismiss?: () => void;
    dismissLabel?: string;
    children?: ReactNode;
}) {
    const titleId = useId();
    const Icon = email ? Mail : Shield;
    if (placement === 'dialog') {
        return (
            <DialogLayout
                className={styles.dialog}
                title={
                    <span className={styles.heading}>
                        <Icon aria-hidden />
                        {title}
                    </span>
                }
            >
                {children}
            </DialogLayout>
        );
    }

    const overlay = placement === 'banner' || placement === 'center';
    return (
        <section
            aria-labelledby={titleId}
            className={`${styles.card} ${overlay ? styles.panel : ''} ${styles[placement]}`}
            data-theme={overlay ? 'dark' : undefined}
        >
            <div className={styles.header}>
                <Icon aria-hidden className={styles.icon} />
                <div className={styles.caption}>
                    <Text
                        id={titleId}
                        as="h2"
                        variant={placement === 'center' ? 'heading-5' : 'heading-6'}
                        weight="semibold"
                    >
                        {title}
                    </Text>
                    {device && (
                        <Text variant="sm" color="secondary" wrap="anywhere">
                            {device}
                        </Text>
                    )}
                </div>
                {headerAction}
                {onDismiss && (
                    <Button size="sm" variant="ghost" iconOnly aria-label={dismissLabel} onPress={onDismiss}>
                        <Close aria-hidden />
                    </Button>
                )}
            </div>
            {children}
        </section>
    );
}

function ApprovalRequest({
    store,
    connectionId,
    request,
    placement,
    onDismiss,
    onApproved,
}: {
    store: Backends;
    connectionId: string;
    request: BackendClientTrustRequest;
    placement: ConfirmationPlacement;
    onDismiss?: () => void;
    onApproved: () => void;
}) {
    const [issued, setIssued] = useState<{ code: string; expiresAt: number }>();
    const [number, setNumber] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const showCodeButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
    const copyCodeButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
    const focusRevealedCode = useRef(false);
    const now = useNow(1000);
    const code = issued && issued.expiresAt > now ? issued.code : undefined;

    useLayoutEffect(() => {
        if (code && focusRevealedCode.current) copyCodeButton.current?.focus();
        focusRevealedCode.current = false;
    }, [code]);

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
            focusRevealedCode.current = document.activeElement === showCodeButton.current;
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

    const needsCode = !request.numberMatch && !code;
    return (
        <TrustCard
            placement={placement}
            title={request.numberMatch ? m.web_approve_new_sign_in() : m.web_new_clowdy_sign_in()}
            device={request.name}
            onDismiss={onDismiss}
            dismissLabel={m.web_hide_sign_in()}
            headerAction={
                needsCode && (
                    <Button
                        ref={showCodeButton}
                        color="contrast"
                        size="sm"
                        isPending={pending}
                        onPress={() => void reveal()}
                    >
                        {m.web_show_confirmation_code()}
                    </Button>
                )
            }
        >
            {request.numberMatch ? (
                <form
                    className={styles.form}
                    onSubmit={event => {
                        event.preventDefault();
                        void approve();
                    }}
                >
                    <Text color="secondary" variant="sm">
                        {m.web_enter_the_number_from_the_new_device()}
                    </Text>
                    <div className={styles.approvalActions}>
                        <CodeInput
                            size="md"
                            length={MATCH_LENGTH}
                            aria-label={m.web_confirmation_number()}
                            value={number}
                            onChange={setNumber}
                            isReadOnly={pending}
                        />
                        <Button
                            type="submit"
                            color="contrast"
                            size="md"
                            isPending={pending}
                            isDisabled={number.length !== MATCH_LENGTH}
                        >
                            {m.web_approve_sign_in()}
                        </Button>
                    </div>
                </form>
            ) : (
                code && (
                    <div className={styles.form}>
                        <Text color="secondary" variant="sm" role="status">
                            {m.web_enter_this_code_on_your_new_device()}
                        </Text>
                        <div className={styles.approvalActions}>
                            <Button
                                ref={copyCodeButton}
                                variant="filled"
                                size="md"
                                color="secondary"
                                className={styles.pairingCode}
                                tooltip={m.common_copy()}
                                isDisabled={pending}
                                onPress={() => {
                                    if (issued && issued.expiresAt > Date.now()) {
                                        copyWithFeedback(code, () => toast.success({ message: m.common_copied() }));
                                    } else {
                                        void reveal();
                                    }
                                }}
                            >
                                {code}
                            </Button>
                            <Button variant="ghost" size="sm" isPending={pending} onPress={() => void reveal()}>
                                <Refresh aria-hidden />
                                {m.desktop_connections_new_code()}
                            </Button>
                        </div>
                    </div>
                )
            )}
            {error && <Text role="alert">{error}</Text>}
        </TrustCard>
    );
}

function ConfirmClient({
    store,
    connectionId,
    clientId,
    request,
    placement,
    requestError,
    onDismiss,
    onUseCode,
    onConfirmed,
    onCanceled,
}: {
    store: Backends;
    connectionId: string;
    clientId: string;
    request: BackendClientTrustRequest;
    placement: ConfirmationPlacement;
    requestError: string;
    onDismiss?: () => void;
    onUseCode: () => Promise<void>;
    onConfirmed: () => void;
    onCanceled: () => void;
}) {
    const [code, setCode] = useState('');
    const [action, setAction] = useState<'confirm' | 'recovery' | 'cancel' | 'useCode'>();
    const [resendAt, setResendAt] = useState<number>();
    const [error, setError] = useState('');
    const [invalidCode, setInvalidCode] = useState(false);
    const now = useNow(1000);
    const emailSent = resendAt !== undefined;
    const resendIn = Math.max(0, Math.ceil(((resendAt ?? now) - now) / 1000));
    const number = request.numberMatch?.number;
    const instructionsId = useId();
    const codeErrorId = useId();
    const secondaryVariant = placement === 'center' ? 'filling' : 'ghost';
    const title = number
        ? m.web_confirm_this_client()
        : emailSent
          ? m.web_check_your_email()
          : m.web_enter_pairing_code();
    const instructions = number
        ? m.web_enter_this_number_on_your_trusted_device()
        : emailSent
          ? m.web_confirmation_code_sent_by_email()
          : undefined;

    const send = async (next: 'confirm' | 'recovery' | 'cancel' | 'useCode') => {
        if (action || (next === 'recovery' && resendAt !== undefined && Date.now() < resendAt)) return;
        setAction(next);
        setError('');
        setInvalidCode(false);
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
            if (next === 'confirm') {
                onConfirmed();
            } else {
                setCode('');
                setResendAt(Date.now() + EMAIL_RESEND_DELAY_MS);
            }
        } catch (error) {
            if (next === 'confirm' && error instanceof BackendRequestError && error.status === 400) {
                setInvalidCode(true);
            } else {
                setError(reasonOf(error));
            }
        } finally {
            setAction(undefined);
        }
    };

    return (
        <TrustCard placement={placement} title={title} email={emailSent} onDismiss={onDismiss}>
            <form
                className={styles.form}
                onSubmit={event => {
                    event.preventDefault();
                    if (!number && code.length === CODE_LENGTH) void send('confirm');
                }}
            >
                {instructions && (
                    <Text id={instructionsId} color="secondary" variant="sm" role={emailSent ? 'status' : undefined}>
                        {instructions}
                    </Text>
                )}
                {number ? (
                    <Text
                        as="code"
                        variant="heading-1"
                        select="all"
                        align="center"
                        className={styles.number}
                        aria-label={m.web_confirmation_number()}
                    >
                        {number}
                    </Text>
                ) : (
                    <CodeInput
                        className={styles.confirmationCode}
                        size="md"
                        mode="alphanumeric"
                        length={CODE_LENGTH}
                        groupSize={4}
                        aria-label={emailSent ? m.web_email_confirmation_code() : m.web_enter_confirmation_code()}
                        aria-describedby={
                            [emailSent && instructionsId, invalidCode && codeErrorId].filter(Boolean).join(' ') ||
                            undefined
                        }
                        autoFocus={placement === 'center' || placement === 'dialog'}
                        value={code}
                        onChange={value => {
                            setCode(value);
                            setInvalidCode(false);
                        }}
                        isInvalid={invalidCode}
                        isReadOnly={Boolean(action)}
                    />
                )}
                {invalidCode && (
                    <Text id={codeErrorId} role="alert" variant="sm" color="danger">
                        {m.web_invalid_confirmation_code()}
                    </Text>
                )}
                {!number && (
                    <Text className={styles.recovery} variant="sm" color="secondary">
                        {emailSent ? m.web_did_not_get_the_confirmation_code() : m.web_dont_have_access_to_the_device()}{' '}
                        <Button
                            variant="inline"
                            size="unset"
                            color="contrast"
                            className={inlineLink}
                            isPending={action === 'recovery'}
                            isDisabled={resendIn > 0 || Boolean(action && action !== 'recovery')}
                            onPress={() => void send('recovery')}
                        >
                            {resendIn > 0
                                ? m.web_resend_confirmation_code_in({ seconds: resendIn })
                                : emailSent
                                  ? m.web_resend_confirmation_code()
                                  : m.web_send_code_to_verified_email()}
                        </Button>
                    </Text>
                )}
                {(error || requestError) && <Text role="alert">{error || requestError}</Text>}
                <div className={styles.footer}>
                    <Button
                        variant={secondaryVariant}
                        size="sm"
                        isPending={action === 'cancel'}
                        isDisabled={Boolean(action && action !== 'cancel')}
                        onPress={() => void send('cancel')}
                    >
                        {m.common_cancel()}
                    </Button>
                    {number ? (
                        <Button
                            variant={secondaryVariant}
                            size="sm"
                            isPending={action === 'useCode'}
                            isDisabled={Boolean(action && action !== 'useCode')}
                            onPress={() => void send('useCode')}
                        >
                            {m.web_use_a_code_instead()}
                        </Button>
                    ) : (
                        <Button
                            type="submit"
                            size="sm"
                            color="contrast"
                            isPending={action === 'confirm'}
                            isDisabled={code.length !== CODE_LENGTH || Boolean(action && action !== 'confirm')}
                        >
                            {emailSent ? m.web_verify() : m.common_confirm()}
                        </Button>
                    )}
                </div>
            </form>
        </TrustCard>
    );
}
