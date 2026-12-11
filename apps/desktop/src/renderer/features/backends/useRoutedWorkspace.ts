import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { HttpTransport } from '../../daemon/httpTransport';
import { purgeRemoteFileDrafts } from '../sidePanel/workspaceTarget';

import type {
    RoutedWorkspaceBridge,
    RoutedWorkspaceResult,
    RoutedWorkspaceSelection,
} from '../../../shared/routedWorkspace';
import type { ChatWorkspaceTarget } from '../sidePanel/workspaceTarget';

type Unavailable = Exclude<RoutedWorkspaceResult['status'], 'connected'> | 'unsupported';
export type RoutedWorkspaceState =
    | { status: 'local' | 'connecting' | Unavailable; lastPlace?: { machineId: string; path: string } }
    | { status: 'connected'; target: ChatWorkspaceTarget };

const keyOf = (selection: RoutedWorkspaceSelection) =>
    JSON.stringify([
        selection.connectionId,
        selection.backendId,
        selection.accountId,
        selection.spaceId,
        selection.chatId,
        selection.machineId,
    ]);
const RETRY_MS = 3000;

/** The window's local transport is never replaced. A routed selection holds a separate, request-correlated adapter. */
export function useRoutedWorkspace(
    selection: RoutedWorkspaceSelection | null | undefined,
    bridge: RoutedWorkspaceBridge | undefined = window.desktop?.routedWorkspace
): RoutedWorkspaceState & { retry: () => void } {
    const key = selection ? keyOf(selection) : undefined;
    const lastPlace = useRef<{ key: string; place: { machineId: string; path: string } } | undefined>(undefined);
    const [generation, setGeneration] = useState(0);
    const attempt = useMemo(() => ({ key, bridge, generation }), [key, bridge, generation]);
    const [result, setResult] = useState<{ attempt: typeof attempt; state: RoutedWorkspaceState }>();
    useEffect(() => {
        if (!selection || !key || !bridge) return;
        // MobX selection records are observable proxies and cannot cross Electron's structured-clone boundary.
        const selected: RoutedWorkspaceSelection = {
            connectionId: selection.connectionId,
            backendId: selection.backendId,
            accountId: selection.accountId,
            spaceId: selection.spaceId,
            chatId: selection.chatId,
            machineId: selection.machineId,
        };
        let active = true;
        let ended = false;
        let transport: HttpTransport | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const requestId = crypto.randomUUID();
        const settle = (status: Unavailable, location?: { machineId: string; path: string }) => {
            if (!active || ended) return;
            ended = true;
            if (location) lastPlace.current = { key, place: location };
            if (status === 'revoked') {
                lastPlace.current = undefined;
                const { connectionId, backendId, accountId, machineId } = selected;
                purgeRemoteFileDrafts({ connectionId, backendId, accountId, machineId });
            }
            transport?.close();
            transport = undefined;
            setResult({
                attempt,
                state: { status, ...(lastPlace.current?.key === key && { lastPlace: lastPlace.current.place }) },
            });
            if (status === 'offline' || status === 'pending' || status === 'not_ready') {
                timer = setTimeout(() => setGeneration(value => value + 1), RETRY_MS);
            }
        };
        setResult({ attempt, state: { status: 'connecting' } });
        const check = () => {
            if (active && !ended && transport && document.visibilityState !== 'hidden')
                void bridge.check?.(requestId).catch(() => undefined);
        };
        window.addEventListener('focus', check);
        document.addEventListener('visibilitychange', check);
        const unsubscribe = bridge.onStatus(event => {
            if (event.requestId === requestId && event.status !== 'connected') settle(event.status, event.lastPlace);
        });
        // Normalize synchronous IPC serialization errors into the same unavailable state as rejected requests.
        void (async () => bridge.open(requestId, selected))().then(
            answer => {
                if (!active || ended || answer.requestId !== requestId) return;
                if (answer.status !== 'connected') {
                    settle(answer.status, answer.lastPlace);
                    return;
                }
                // Only the trusted bridge supplies this per-selection loopback address. Never use a backend URL or local fallback.
                if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(answer.address.url) || !answer.address.token) {
                    void bridge.close(requestId).catch(() => undefined);
                    settle('missing');
                    return;
                }
                const { binding } = answer;
                lastPlace.current = {
                    key,
                    place: { machineId: selected.machineId, path: binding.workspace?.path ?? binding.folder.path },
                };
                transport = new HttpTransport({ ...answer.address, mode: 'enrolled-http-sse' });
                setResult({
                    attempt,
                    state: {
                        status: 'connected',
                        target: {
                            ...selected,
                            authorization: 'full-workspace',
                            projectId: binding.projectId,
                            bindingChatId: binding.chatId,
                            operations: answer.operations,
                            checkWorkspace: check,
                            openPreview: bridge.openPreview
                                ? async name => {
                                      if (!active || ended) throw new Error('Workspace unavailable');
                                      const result = await bridge.openPreview!(requestId, name);
                                      if (!active || ended) throw new Error('Workspace changed');
                                      return result;
                                  }
                                : undefined,
                            place: {
                                folder: binding.folder,
                                ...(binding.workspace && { workspace: binding.workspace }),
                            },
                            transport,
                        },
                    },
                });
            },
            () => settle('offline')
        );
        return () => {
            active = false;
            clearTimeout(timer);
            unsubscribe();
            window.removeEventListener('focus', check);
            document.removeEventListener('visibilitychange', check);
            transport?.close();
            void bridge.close(requestId).catch(() => undefined);
        };
    }, [attempt]);
    const state: RoutedWorkspaceState = !selection
        ? { status: 'local' }
        : !bridge
          ? { status: 'unsupported' }
          : result?.attempt === attempt
            ? result.state
            : { status: 'connecting' };
    return { ...state, retry: () => setGeneration(value => value + 1) };
}

/** A routed chat may be selected while its workspace is still unavailable. Local views receive undefined. */
export const RoutedWorkspaceStateContext = createContext<(RoutedWorkspaceState & { retry: () => void }) | undefined>(
    undefined
);
export const useRoutedWorkspaceState = () => useContext(RoutedWorkspaceStateContext);
