import { Button } from '@clowdy/components/Button';
import { CodeInput } from '@clowdy/components/CodeInput';
import { CopyButton } from '@clowdy/components/CopyButton';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowRight, Shield } from '@clowdy/icons/14';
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
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

const POLL_MS = 5000;

export function openClientTrustConfirmation(store: Backends, connection: BackendConnection) {
    openFormDialog({
        width: 420,
        ariaLabel: m.web_confirm_this_client(),
        component: <ClientTrustDialog store={store} connection={connection} />,
    });
}

function ClientTrustDialog({ store, connection }: { store: Backends; connection: BackendConnection }) {
    const { modal } = useModalContext();
    const onStatus = useCallback(
        (status: BackendClientTrustStatus) => {
            if (status.trusted) modal.close(true);
        },
        [modal]
    );
    return (
        <DialogLayout title={m.web_confirm_this_client()}>
            <ClientTrustControl
                store={store}
                connection={connection}
                clientName={window.desktop ? thisComputerName() : m.web_browser_client()}
                inAccount
                onStatus={onStatus}
            />
        </DialogLayout>
    );
}

export const ClientTrustNotice = observer(function ClientTrustNotice({
    inAccount = false,
    onStatus,
}: {
    inAccount?: boolean;
    onStatus?: (status: BackendClientTrustStatus) => void;
}) {
    const root = useRootStore();
    const store = root.backends;
    const connection = store?.activeRemote;
    if (!store || !connection?.user || !isConnected(connection)) return null;
    const browser = root.cloudOnly ? describeClientAgent(navigator.userAgent) : undefined;
    const machine = store.directories
        .get(connection.id)
        ?.machines.find(item => isThisComputer(item, connection.backendId, store.worker.memberships));
    const clientName = browser
        ? [browser.browser ?? m.web_browser_client(), browser.platform].filter(Boolean).join(', ')
        : (machine?.name ?? thisComputerName());
    return (
        <ClientTrustControl
            key={JSON.stringify([connection.id, connection.url, connection.backendId, connection.user.id])}
            store={store}
            connection={connection}
            clientName={clientName}
            inAccount={inAccount}
            onStatus={onStatus}
        />
    );
});

function ClientTrustControl({
    store,
    connection,
    clientName,
    inAccount,
    onStatus,
}: {
    store: Backends;
    connection: BackendConnection;
    clientName: string;
    inAccount: boolean;
    onStatus?: (status: BackendClientTrustStatus) => void;
}) {
    const [status, setStatus] = useState<BackendClientTrustStatus>();
    const [open, setOpen] = useState(false);
    const [requesting, setRequesting] = useState(false);
    const [error, setError] = useState('');
    const [hidden, setHidden] = useState<string[]>([]);
    const prompted = useRef(false);
    const read = useRef(0);
    const connectionId = connection.id;

    const refresh = useCallback(async () => {
        const attempt = ++read.current;
        const next = await store.request<BackendClientTrustStatus>(connectionId, 'GET', '/v1/client-trust');
        if (attempt === read.current && next?.id) setStatus(next);
    }, [store, connectionId]);

    useEffect(() => {
        if (status) onStatus?.(status);
    }, [onStatus, status]);

    useEffect(() => {
        if (!inAccount && status?.trusted) void store.refreshDirectory(connection);
    }, [connection, inAccount, status?.trusted, store]);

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

    const pending = status?.requests.find(request => request.clientId === status.id && request.expiresAt > Date.now());
    const next = status?.requests
        .filter(request => request.expiresAt > Date.now() && (inAccount || !hidden.includes(request.id)))
        .sort((a, b) => a.expiresAt - b.expiresAt)[0];
    const needsConfirmation = Boolean(status && !status.trusted);

    const requestCode = useCallback(async () => {
        setError('');
        setRequesting(true);
        try {
            await store.request(connectionId, 'POST', '/v1/client-trust/request', { name: clientName });
            await refresh();
        } catch (error) {
            setError(reasonOf(error));
        } finally {
            setRequesting(false);
        }
    }, [store, connectionId, clientName, refresh]);

    useEffect(() => {
        if (inAccount || !status || prompted.current) return;
        prompted.current = true;
        if (status.trusted) return;
        setOpen(true);
        if (!pending) void requestCode();
    }, [inAccount, pending, requestCode, status]);

    if (!status || (!needsConfirmation && !next)) return null;

    const label = needsConfirmation ? m.web_confirm_this_client() : m.web_new_clowdy_sign_in();
    const content =
        status.trusted && next ? (
            <ApprovalRequest
                key={next.id}
                store={store}
                connectionId={connectionId}
                request={next}
                onHide={
                    inAccount
                        ? undefined
                        : () => {
                              setHidden(current => [...current, next.id]);
                              if (!status.requests.some(item => item.id !== next.id && !hidden.includes(item.id))) {
                                  setOpen(false);
                              }
                          }
                }
            />
        ) : (
            <div className={styles.form}>
                <Text color="secondary" variant="sm">
                    {m.web_use_code_from_trusted_client()}
                </Text>
                {pending ? (
                    <ConfirmClient
                        key={pending.id}
                        store={store}
                        connectionId={connectionId}
                        clientId={status.id}
                        request={pending}
                        onConfirmed={() => {
                            setOpen(false);
                            if (inAccount) void store.refreshDirectory(connection);
                            void refresh().catch(() => undefined);
                        }}
                        onCanceled={() => {
                            setOpen(false);
                            void refresh().catch(() => undefined);
                        }}
                    />
                ) : (
                    <Button size="sm" isPending={requesting} onPress={() => void requestCode()}>
                        {m.web_request_confirmation_code()}
                    </Button>
                )}
                {error && <Text role="alert">{error}</Text>}
            </div>
        );

    if (inAccount) return <SettingsLayout.Section title={label}>{content}</SettingsLayout.Section>;

    return (
        <div className={styles.pill}>
            <div className={styles.icon}>
                <Shield aria-hidden />
            </div>
            <Text variant="sm" weight="medium" truncate role="status" className={styles.label}>
                {label}
            </Text>
            <PopoverTrigger isOpen={open} onOpenChange={setOpen}>
                <Button size="sm" color="contrast" aria-label={label}>
                    {status.trusted ? m.web_review_sign_in() : m.web_enter_confirmation_code()}
                    <ArrowRight aria-hidden />
                </Button>
                <Popover placement="bottom start" spacing="lg" width={340} aria-label={label}>
                    {content}
                </Popover>
            </PopoverTrigger>
        </div>
    );
}

function ApprovalRequest({
    store,
    connectionId,
    request,
    onHide,
}: {
    store: Backends;
    connectionId: string;
    request: BackendClientTrustRequest;
    onHide?: () => void;
}) {
    const [issued, setIssued] = useState<{ code: string; expiresAt: number }>();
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
                {
                    requestId: request.id,
                }
            );
            setIssued(result);
        } catch (error) {
            setError(reasonOf(error));
        } finally {
            setPending(false);
        }
    };

    return (
        <div className={styles.request}>
            <Text variant="sm" weight="medium" truncate>
                {request.name}
            </Text>
            {code ? (
                <div className={styles.code}>
                    <Text as="code" select="all">
                        {code}
                    </Text>
                    <CopyButton value={code} size="sm" aria-label={m.desktop_connections_copy_pairing_code()} />
                    <Button variant="filling" size="sm" isPending={pending} onPress={() => void reveal()}>
                        {m.desktop_connections_new_code()}
                    </Button>
                </div>
            ) : (
                <Button variant="filling" size="sm" isPending={pending} onPress={() => void reveal()}>
                    {m.web_show_confirmation_code()}
                </Button>
            )}
            {onHide && (
                <Button variant="ghost" size="sm" onPress={onHide}>
                    {m.web_hide_sign_in()}
                </Button>
            )}
            {error && <Text role="alert">{error}</Text>}
        </div>
    );
}

function ConfirmClient({
    store,
    connectionId,
    clientId,
    request,
    onConfirmed,
    onCanceled,
}: {
    store: Backends;
    connectionId: string;
    clientId: string;
    request: BackendClientTrustRequest;
    onConfirmed: () => void;
    onCanceled: () => void;
}) {
    const [code, setCode] = useState('');
    const [action, setAction] = useState<'confirm' | 'recovery' | 'cancel'>();
    const [emailSent, setEmailSent] = useState(false);
    const [error, setError] = useState('');

    const send = async (next: 'confirm' | 'recovery' | 'cancel') => {
        setAction(next);
        setError('');
        try {
            if (next === 'cancel') {
                await store.request(connectionId, 'DELETE', `/v1/client-trust/${encodeURIComponent(clientId)}`);
                onCanceled();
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
                if (code.length === 8 && !action) void send('confirm');
            }}
        >
            <CodeInput
                mode="alphanumeric"
                length={8}
                groupSize={4}
                aria-label={m.web_enter_confirmation_code()}
                value={code}
                onChange={value => setCode(value.toUpperCase())}
            />
            {error && <Text role="alert">{error}</Text>}
            {emailSent && <Text role="status">{m.web_confirmation_code_sent_by_email()}</Text>}
            <div className={styles.actions}>
                <Button
                    variant="ghost"
                    size="sm"
                    isPending={action === 'cancel'}
                    isDisabled={Boolean(action && action !== 'cancel')}
                    onPress={() => void send('cancel')}
                >
                    {m.common_cancel()}
                </Button>
                <Button
                    variant="ghost"
                    size="sm"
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
                    isPending={action === 'confirm'}
                    isDisabled={code.length !== 8 || Boolean(action && action !== 'confirm')}
                >
                    {m.common_confirm()}
                </Button>
            </div>
        </form>
    );
}
