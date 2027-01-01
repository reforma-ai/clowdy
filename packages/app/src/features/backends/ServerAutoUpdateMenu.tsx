import { MenuItem, MenuSection } from '@clowdy/components/List';
import { OverlayTriggerStateContext } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { SwitchIndicator } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Refresh, Repeat } from '@clowdy/icons/14';
import { ROUTES } from '@clowdy/protocol';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import { BackendRequestError, backends } from './backendsStore';
import { openServerUpdateDialog } from './ServerUpdateDialog';

import type { ServerAutoUpdateSettings, ServerUpdateOperation, ServerUpdateStatus } from '@clowdy/protocol';
import type { CSSProperties } from 'react';

export type ServerAutoUpdateRequest = (enabled?: boolean) => Promise<ServerAutoUpdateSettings | null>;

type AutoUpdateMenuState =
    | { kind: 'loading' }
    | { kind: 'ready'; enabled: boolean; saving: boolean }
    | { kind: 'unavailable' }
    | { kind: 'error'; message: string };

export async function cloudServerAutoUpdate(
    connectionId: string,
    machineId: string,
    enabled?: boolean
): Promise<ServerAutoUpdateSettings | null> {
    const route = `/v1/machines/${encodeURIComponent(machineId)}/daemon${ROUTES.serverAutoUpdate}`;
    try {
        const result =
            enabled === undefined
                ? await backends.request(connectionId, 'GET', route)
                : await backends.request(connectionId, 'POST', route, { enabled });
        if (enabled === undefined && result === null) return null;
        if (typeof result !== 'object' || !result || !('enabled' in result) || typeof result.enabled !== 'boolean') {
            throw new Error(m.desktop_connections_could_not_read_automatic_updates());
        }
        return { enabled: result.enabled };
    } catch (error) {
        if (
            enabled === undefined &&
            error instanceof BackendRequestError &&
            (error.status === 400 || error.status === 404)
        ) {
            return null;
        }
        throw error;
    }
}

/**
 * Loads automatic server update settings whenever the enclosing menu opens, and renders an inline toggle item.
 */
export function ServerAutoUpdateMenuSection({
    targetKey,
    request,
}: {
    targetKey: string;
    request: ServerAutoUpdateRequest;
}) {
    const triggerState = useContext(OverlayTriggerStateContext);
    const isOpen = triggerState?.isOpen ?? true;
    const [state, setState] = useState<AutoUpdateMenuState>({ kind: 'loading' });
    const requestRef = useRef(request);
    requestRef.current = request;
    const seqRef = useRef(0);
    const activeRef = useRef(false);

    const load = useCallback(async () => {
        const seq = ++seqRef.current;
        setState({ kind: 'loading' });
        try {
            const result = await requestRef.current();
            if (!activeRef.current || seq !== seqRef.current) return;
            setState(
                result === null ? { kind: 'unavailable' } : { kind: 'ready', enabled: result.enabled, saving: false }
            );
        } catch (failure) {
            if (!activeRef.current || seq !== seqRef.current) return;
            setState({ kind: 'error', message: reasonOf(failure) });
        }
    }, []);

    useEffect(() => {
        if (!isOpen) {
            activeRef.current = false;
            seqRef.current += 1;
            return;
        }
        activeRef.current = true;
        void load();
        return () => {
            activeRef.current = false;
            seqRef.current += 1;
        };
    }, [isOpen, load, targetKey]);

    const toggle = async () => {
        if (state.kind !== 'ready' || state.saving) return;
        const seq = seqRef.current;
        const previous = state.enabled;
        setState({ kind: 'ready', enabled: previous, saving: true });
        try {
            const result = await requestRef.current(!previous);
            if (!activeRef.current || seq !== seqRef.current) return;
            setState(
                result === null ? { kind: 'unavailable' } : { kind: 'ready', enabled: result.enabled, saving: false }
            );
        } catch (failure) {
            if (!activeRef.current || seq !== seqRef.current) return;
            toast.error({ message: reasonOf(failure) });
            // The host may have saved the choice before the connection was lost.
            const refreshed = await requestRef.current().catch(() => undefined);
            if (!activeRef.current || seq !== seqRef.current) return;
            if (refreshed === null) setState({ kind: 'unavailable' });
            else if (refreshed) setState({ kind: 'ready', enabled: refreshed.enabled, saving: false });
            else setState({ kind: 'ready', enabled: previous, saving: false });
        }
    };

    if (state.kind === 'ready') {
        return (
            <MenuSection
                aria-label={m.desktop_connections_automatic_updates()}
                selectionMode="multiple"
                selectedKeys={state.enabled ? ['auto-update'] : []}
                onSelectionChange={() => void toggle()}
            >
                <MenuItem
                    id="auto-update"
                    text={m.desktop_connections_automatic_updates()}
                    icon={<Repeat />}
                    shouldCloseOnSelect={false}
                    aria-busy={state.saving || undefined}
                    endAffix={<SwitchIndicator isSelected={state.enabled} isPending={state.saving} />}
                />
            </MenuSection>
        );
    }

    const unavailable = state.kind === 'unavailable';
    const disabled = state.kind !== 'error';
    const title = unavailable
        ? m.desktop_connections_automatic_updates_unavailable()
        : state.kind === 'error'
          ? state.message
          : undefined;
    return (
        <MenuItem
            id="auto-update"
            text={m.desktop_connections_automatic_updates()}
            icon={<Repeat />}
            shouldCloseOnSelect={false}
            isDisabled={disabled}
            aria-busy={state.kind === 'loading' || undefined}
            title={title}
            endAffix={disabled ? <SwitchIndicator isSelected={false} /> : undefined}
            onAction={state.kind === 'error' ? () => void load() : undefined}
        />
    );
}

export interface ServerUpdateRequest {
    check: (statusOnly?: boolean) => Promise<ServerUpdateStatus>;
    apply: (version: number) => Promise<ServerUpdateOperation>;
}

export function cloudServerUpdate(connectionId: string, machineId: string): ServerUpdateRequest {
    const route = `/v1/machines/${encodeURIComponent(machineId)}/daemon${ROUTES.serverUpdate}`;
    let supportsStatusOnly = true;
    return {
        check: async statusOnly => {
            if (statusOnly && supportsStatusOnly) {
                try {
                    return (await backends.request(connectionId, 'GET', `${route}?status=1`)) as ServerUpdateStatus;
                } catch (error) {
                    if (!(error instanceof BackendRequestError) || ![400, 403, 404].includes(error.status)) throw error;
                    // An older backend may reject an unknown query before forwarding it to the daemon.
                    supportsStatusOnly = false;
                }
            }
            return (await backends.request(connectionId, 'GET', route)) as ServerUpdateStatus;
        },
        apply: async version =>
            (await backends.request(connectionId, 'POST', route, { version })) as ServerUpdateOperation,
    };
}

function showServerCheckError(detail: string | undefined) {
    const title = m.desktop_connections_server_check_failed();
    const message = detail?.trim();
    toast.error(message && message !== title ? { title, message } : { message: title });
}

/** Metadata is requested only while the menu is open, including reconciliation after reconnect. */
export function ServerUpdateMenuSection({
    targetKey,
    request,
    onClose,
}: {
    targetKey: string;
    request: ServerUpdateRequest;
    onClose?: () => void;
}) {
    const triggerState = useContext(OverlayTriggerStateContext);
    const isOpen = triggerState?.isOpen ?? true;
    const [status, setStatus] = useState<ServerUpdateStatus>();
    const [error, setError] = useState<string>();
    const [checking, setChecking] = useState(false);
    const requestRef = useRef(request);
    requestRef.current = request;
    const generation = useRef(0);
    const inFlight = useRef<{ seq: number; notifyOnFailure: boolean } | undefined>(undefined);
    const load = useCallback(async (manual = false) => {
        if (inFlight.current?.seq === generation.current) {
            if (manual) inFlight.current.notifyOnFailure = true;
            return;
        }
        const seq = generation.current;
        const flight = { seq, notifyOnFailure: manual };
        inFlight.current = flight;
        setChecking(true);
        try {
            const result = await requestRef.current.check();
            if (seq === generation.current) {
                setStatus(result);
                setError(undefined);
            }
            if (flight.notifyOnFailure) {
                flight.notifyOnFailure = false;
                if (!result.supported) showServerCheckError(result.reason);
                else if (result.discoveryError) showServerCheckError(result.discoveryError);
            }
        } catch (failure) {
            const message = reasonOf(failure);
            if (seq === generation.current) setError(message);
            if (flight.notifyOnFailure) {
                flight.notifyOnFailure = false;
                showServerCheckError(message);
            }
        } finally {
            if (inFlight.current === flight) inFlight.current = undefined;
            if (seq === generation.current) setChecking(false);
        }
    }, []);
    useEffect(() => {
        generation.current++;
        setStatus(undefined);
        setError(undefined);
        setChecking(false);
        if (!isOpen) return;
        void load();
        return () => {
            generation.current++;
        };
    }, [isOpen, targetKey, load]);
    const operation = status?.supported ? status.operation : null;
    const running = operation?.status === 'running';
    const version = status?.supported ? status.availableVersion : null;
    const installedVersion =
        status?.supported && !running && !version && !error && !status.discoveryError ? status.installedVersion : null;
    const open = () => {
        const statusOnly = status?.supported ? status.canCheckOperation : undefined;
        if (running) {
            onClose?.();
            triggerState?.close();
            openServerUpdateDialog(targetKey, { request, version: operation.version, operation, statusOnly });
        } else if (version && !error) {
            onClose?.();
            triggerState?.close();
            openServerUpdateDialog(targetKey, { request, version, statusOnly });
        } else {
            void load(true);
        }
    };
    const issueOperation =
        operation && (operation.status === 'failed' || operation.status === 'busy') ? operation : null;
    const detail =
        error ??
        (status?.supported
            ? [
                  status.discoveryError,
                  issueOperation &&
                      m.desktop_connections_server_operation({
                          status: issueOperation.status,
                          version: issueOperation.version,
                      }),
                  (issueOperation ?? (running ? operation : null))?.detail,
              ]
                  .filter(Boolean)
                  .join('\n') || undefined
            : status?.reason);
    const description =
        installedVersion !== null
            ? checking
                ? m.desktop_connections_server_checking_updates()
                : m.desktop_connections_server_up_to_date({ version: installedVersion })
            : undefined;
    return (
        <MenuItem
            id="server-update"
            text={
                running
                    ? operation.phase === 'waiting-for-idle'
                        ? m.desktop_connections_server_update_scheduled()
                        : m.desktop_connections_updating_server()
                    : version
                      ? m.desktop_connections_server_update_to({ version })
                      : m.desktop_connections_check_for_server_updates()
            }
            description={description}
            stacked={Boolean(description)}
            data-align={description ? 'center' : undefined}
            icon={
                checking ? (
                    <Spinner style={{ '--spinner-size': 'var(--spacing-14)' } as CSSProperties} aria-hidden="true" />
                ) : (
                    <Refresh />
                )
            }
            aria-busy={checking || undefined}
            title={detail}
            shouldCloseOnSelect={Boolean(running || (version && !error))}
            isDisabled={status?.supported === false}
            onAction={open}
        />
    );
}
