import { MenuItem, MenuSection } from '@clowdy/components/List';
import { OverlayTriggerStateContext } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { SwitchIndicator } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Refresh } from '@clowdy/icons/14';
import { ROUTES } from '@clowdy/protocol';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import { BackendRequestError, backends } from './backendsStore';

import type { ServerAutoUpdateSettings, ServerUpdateOperation, ServerUpdateStatus } from '@clowdy/protocol';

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
                    icon={<Refresh />}
                    shouldCloseOnSelect={false}
                    aria-busy={state.saving || undefined}
                    endAffix={<SwitchIndicator isSelected={state.enabled} isPending={state.saving} />}
                />
            </MenuSection>
        );
    }

    const unavailable = state.kind === 'unavailable';
    const description = unavailable
        ? m.desktop_connections_automatic_updates_unavailable()
        : state.kind === 'error'
          ? state.message
          : undefined;
    return (
        <MenuItem
            id="auto-update"
            text={m.desktop_connections_automatic_updates()}
            icon={<Refresh />}
            shouldCloseOnSelect={false}
            isDisabled={unavailable}
            // Keep the explanation readable while the disabled action label and icon stay muted.
            style={unavailable ? { opacity: 1, color: 'var(--color-secondary-muted-text)' } : undefined}
            aria-busy={state.kind === 'loading' || undefined}
            stacked={state.kind !== 'loading'}
            description={
                description && (
                    <Text color={unavailable ? 'default' : 'inherit'} whitespace="normal" wrap="anywhere">
                        {description}
                    </Text>
                )
            }
            endAffix={state.kind === 'loading' ? <Spinner size="xs" aria-hidden="true" /> : undefined}
            onAction={state.kind === 'error' ? () => void load() : undefined}
        />
    );
}

export interface ServerUpdateRequest {
    check: () => Promise<ServerUpdateStatus>;
    apply: (version: number) => Promise<ServerUpdateOperation>;
}

export function cloudServerUpdate(connectionId: string, machineId: string): ServerUpdateRequest {
    const route = `/v1/machines/${encodeURIComponent(machineId)}/daemon${ROUTES.serverUpdate}`;
    return {
        check: async () => (await backends.request(connectionId, 'GET', route)) as ServerUpdateStatus,
        apply: async version =>
            (await backends.request(connectionId, 'POST', route, { version })) as ServerUpdateOperation,
    };
}

/** Metadata is requested only while the menu is open, including reconciliation after reconnect. */
export function ServerUpdateMenuSection({ targetKey, request }: { targetKey: string; request: ServerUpdateRequest }) {
    const triggerState = useContext(OverlayTriggerStateContext);
    const isOpen = triggerState?.isOpen ?? true;
    const [status, setStatus] = useState<ServerUpdateStatus>();
    const [error, setError] = useState<string>();
    const [pending, setPending] = useState(false);
    const requestRef = useRef(request);
    requestRef.current = request;
    const generation = useRef(0);
    const checkSequence = useRef(0);
    const inFlight = useRef<number | undefined>(undefined);
    const load = useCallback(async () => {
        if (inFlight.current === generation.current) return;
        const seq = generation.current;
        inFlight.current = seq;
        const check = ++checkSequence.current;
        try {
            const result = await requestRef.current.check();
            if (seq !== generation.current || check !== checkSequence.current) return;
            setStatus(result);
            setError(undefined);
        } catch (failure) {
            if (seq === generation.current && check === checkSequence.current) setError(reasonOf(failure));
        } finally {
            if (inFlight.current === seq && check === checkSequence.current) inFlight.current = undefined;
        }
    }, []);
    useEffect(() => {
        generation.current++;
        setStatus(undefined);
        setError(undefined);
        setPending(false);
        if (!isOpen) return;
        void load();
        return () => {
            generation.current++;
        };
    }, [isOpen, targetKey, load]);
    const running = pending || (status?.supported && status.operation?.status === 'running');
    useEffect(() => {
        if (!isOpen || !running || pending) return;
        const timer = setInterval(() => void load(), 5000);
        return () => clearInterval(timer);
    }, [isOpen, running, pending, load]);
    const version = status?.supported ? status.availableVersion : null;
    const apply = async () => {
        if (!version || running) return;
        const seq = generation.current;
        checkSequence.current++;
        inFlight.current = undefined;
        setPending(true);
        const progress = toast.progress({
            title: m.desktop_connections_updating_server(),
            total: 1,
            initialValue: null,
        });
        try {
            const operation = await requestRef.current.apply(version);
            if (seq === generation.current) {
                setStatus(previous => (previous?.supported ? { ...previous, operation } : previous));
                await load();
            }
        } catch (failure) {
            if (seq === generation.current) setError(reasonOf(failure));
        } finally {
            progress.close();
            if (seq === generation.current) setPending(false);
        }
    };
    const description =
        error ??
        (status?.supported
            ? [
                  m.desktop_connections_server_versions({
                      current: status.installedVersion,
                      available: status.availableVersion ?? status.installedVersion,
                  }),
                  status.discoveryError,
                  status.operation &&
                      m.desktop_connections_server_operation({
                          status: status.operation.status,
                          version: status.operation.version,
                      }),
                  status.operation?.detail,
              ]
                  .filter(Boolean)
                  .join(' — ')
            : status?.reason);
    return (
        <MenuItem
            id="server-update"
            text={
                running
                    ? m.desktop_connections_updating_server()
                    : version
                      ? m.desktop_connections_update_server()
                      : m.desktop_connections_check_for_server_updates()
            }
            icon={<Refresh />}
            description={description}
            stacked={Boolean(description)}
            shouldCloseOnSelect={false}
            isDisabled={Boolean(running) || status?.supported === false}
            onAction={() => void (version && !error ? apply() : load())}
        />
    );
}
