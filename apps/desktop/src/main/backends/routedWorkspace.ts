import { createHash } from 'node:crypto';

import { ROUTED_WORKSPACE_CHANNELS } from '../../shared/routedWorkspace';
import { PreviewConnection } from './previewConnection';
import { BackendInputError, type BackendService, type WorkspaceContext } from './service';

import type { BackendChat, BackendChatBinding, BackendChatBindingStatus } from '@clowdy/protocol';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { RoutedWorkspaceResult, RoutedWorkspaceSelection } from '../../shared/routedWorkspace';

const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const text = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 32768 && !value.includes('\0');

export function parseRoutedSelection(value: unknown): RoutedWorkspaceSelection {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new BackendInputError('Invalid chat selection');
    const input = value as Record<string, unknown>;
    const keys = ['connectionId', 'backendId', 'accountId', 'spaceId', 'chatId', 'machineId'] as const;
    if (Object.keys(input).length !== keys.length || !keys.every(key => id(input[key])))
        throw new BackendInputError('Invalid chat selection');
    return Object.fromEntries(keys.map(key => [key, input[key]])) as unknown as RoutedWorkspaceSelection;
}

/** Pick validated fields only: unexpected backend response fields never reach preload. */
export function parseChatBinding(value: unknown): BackendChatBinding | undefined {
    if (!value || typeof value !== 'object') return;
    const b = value as Record<string, unknown>;
    if (b.state === 'pending' || b.state === 'not_ready' || b.state === 'missing') return { state: b.state };
    if (b.state !== 'ready' || !id(b.projectId) || !id(b.chatId) || !b.folder || typeof b.folder !== 'object') return;
    const folder = b.folder as Record<string, unknown>;
    if (!id(folder.id) || !text(folder.path)) return;
    const binding: Extract<BackendChatBinding, { state: 'ready' }> = {
        state: 'ready',
        projectId: b.projectId as never,
        chatId: b.chatId as never,
        folder: { id: folder.id as never, path: folder.path },
    };
    if (b.workspace !== undefined) {
        if (!b.workspace || typeof b.workspace !== 'object') return;
        const w = b.workspace as Record<string, unknown>;
        if (
            !id(w.id) ||
            w.folderId !== folder.id ||
            !text(w.path) ||
            typeof w.managed !== 'boolean' ||
            typeof w.ready !== 'boolean' ||
            (w.branch !== undefined && !text(w.branch)) ||
            (w.comparisonBase !== undefined && !text(w.comparisonBase))
        )
            return;
        binding.workspace = {
            id: w.id as never,
            folderId: folder.id as never,
            path: w.path,
            managed: w.managed,
            ready: w.ready,
            ...(typeof w.branch === 'string' && { branch: w.branch }),
            ...(typeof w.comparisonBase === 'string' && { comparisonBase: w.comparisonBase }),
        };
    }
    return binding;
}

export function parseChatBindingStatus(value: unknown): BackendChatBindingStatus | undefined {
    if (!value || typeof value !== 'object') return;
    const input = value as Record<string, unknown>;
    if (input.state === 'unavailable') return { state: 'unavailable' };
    if (input.state !== 'missing-worktree') return parseChatBinding(value);
    const binding = parseChatBinding({ ...input, state: 'ready' });
    if (binding?.state !== 'ready' || !binding.workspace) return;
    return { ...binding, state: 'missing-worktree', workspace: binding.workspace };
}

interface Active {
    requestId: string;
    selection: RoutedWorkspaceSelection;
    context: WorkspaceContext;
    abort: AbortController;
    ready?: Extract<RoutedWorkspaceResult, { status: 'connected' }>;
    preview?: PreviewConnection;
    previewAttempt?: object;
    checking?: Promise<void>;
    lastPlace?: { machineId: string; path: string };
    ended?: Exclude<RoutedWorkspaceResult['status'], 'connected'>;
}

/** One selection per WebContents; other windows keep their own independent main-owned handles. */
export class RoutedWorkspaces {
    readonly #active = new Map<WebContents, Active>();
    readonly #watched = new WeakSet<WebContents>();
    constructor(private readonly service: BackendService) {
        service.onWorkspaceInvalidated(connectionId => {
            for (const [sender, active] of this.#active) {
                if (active.selection.connectionId === connectionId) this.#stop(sender, 'revoked');
            }
        });
    }

    #stop(sender: WebContents, status: Exclude<RoutedWorkspaceResult['status'], 'connected'>): void {
        const active = this.#active.get(sender);
        if (!active) return;
        active.ended = status;
        if (status === 'revoked') active.lastPlace = undefined;
        this.#active.delete(sender);
        active.abort.abort();
        active.preview?.stop();
        void active.context.stop().catch(() => undefined);
        if (!sender.isDestroyed())
            sender.send(ROUTED_WORKSPACE_CHANNELS.status, {
                requestId: active.requestId,
                status,
                ...(active.lastPlace && { lastPlace: active.lastPlace }),
            });
    }

    close(sender: WebContents, requestId: string): void {
        if (this.#active.get(sender)?.requestId === requestId) this.#stop(sender, 'cancelled');
    }

    async check(sender: WebContents, requestId: string): Promise<void> {
        const active = this.#active.get(sender);
        if (!active?.ready || active.requestId !== requestId) return;
        if (active.checking) return active.checking;
        active.checking = (async () => {
            try {
                const ready = active.ready!;
                const rich = ready.operations?.includes('chat-binding-status');
                const response = await fetch(
                    `${ready.address.url}/v1/spaces/${active.selection.spaceId}/chats/${active.selection.chatId}/binding${rich ? '/status' : ''}`,
                    {
                        headers: { authorization: `Bearer ${ready.address.token}` },
                        signal: AbortSignal.any([active.abort.signal, AbortSignal.timeout(10000)]),
                        redirect: 'error',
                    }
                );
                const binding = response.ok
                    ? (rich ? parseChatBindingStatus : parseChatBinding)(await response.json())
                    : undefined;
                if (this.#active.get(sender) !== active) return;
                if (!response.ok) {
                    this.#stop(sender, response.status === 401 || response.status === 403 ? 'revoked' : 'unavailable');
                    return;
                }
                if (!binding) {
                    this.#stop(sender, 'unavailable');
                    return;
                }
                if (binding.state === 'missing-worktree')
                    active.lastPlace = { machineId: active.selection.machineId, path: binding.workspace.path };
                if (binding.state !== 'ready') {
                    this.#stop(sender, binding.state);
                    return;
                }
                if (JSON.stringify(binding) !== JSON.stringify(ready.binding)) this.#stop(sender, 'not_ready');
            } catch {
                if (this.#active.get(sender) === active) this.#stop(sender, 'unavailable');
            } finally {
                active.checking = undefined;
            }
        })();
        return active.checking;
    }

    async openPreview(sender: WebContents, requestId: string, name: string): Promise<{ url: string }> {
        const active = this.#active.get(sender);
        const ready = active?.ready;
        if (
            !active ||
            active.requestId !== requestId ||
            !ready ||
            !ready.operations?.includes('chat-preview-http') ||
            !ready.operations?.includes('chat-server-list')
        )
            throw new BackendInputError('Preview is unavailable');
        active.preview?.stop();
        const attempt = {};
        active.previewAttempt = attempt;
        const response = await fetch(
            `${ready.address.url}/v1/spaces/${active.selection.spaceId}/chats/${active.selection.chatId}/servers`,
            {
                headers: { authorization: `Bearer ${ready.address.token}` },
                signal: AbortSignal.any([active.abort.signal, AbortSignal.timeout(10000)]),
                redirect: 'error',
            }
        );
        const list: unknown = response.ok ? await response.json() : undefined;
        if (
            this.#active.get(sender) !== active ||
            active.previewAttempt !== attempt ||
            !list ||
            typeof list !== 'object' ||
            !('servers' in list) ||
            !Array.isArray(list.servers)
        )
            throw new BackendInputError('Preview is unavailable');
        const entry = list.servers.find(
            (entry: unknown) => entry && typeof entry === 'object' && 'name' in entry && entry.name === name
        );
        if (!entry || typeof entry.url !== 'string' || entry.status === 'invalid')
            throw new BackendInputError('Preview is unavailable');
        const endpoint = new URL(entry.url);
        if (
            endpoint.protocol !== 'http:' ||
            !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
            endpoint.username ||
            endpoint.password
        )
            throw new BackendInputError('Preview is unavailable');
        const expectedEndpoint = createHash('sha256').update(endpoint.href).digest('hex');
        const binding = ready.binding;
        const expectedPlace = {
            projectId: binding.projectId,
            chatId: binding.chatId,
            folderId: binding.folder.id,
            workspaceId: binding.workspace?.id ?? null,
        };
        const preview = new PreviewConnection((path, signal) =>
            fetch(
                `${ready.address.url}/v1/spaces/${active.selection.spaceId}/chats/${active.selection.chatId}/preview`,
                {
                    method: 'POST',
                    headers: { authorization: `Bearer ${ready.address.token}`, 'content-type': 'application/json' },
                    body: JSON.stringify({ expectedPlace, expectedEndpoint, name, path }),
                    signal: AbortSignal.any([signal, active.abort.signal]),
                    redirect: 'error',
                }
            )
        );
        active.preview = preview;
        try {
            const url = await preview.start();
            if (this.#active.get(sender) !== active || active.preview !== preview || active.previewAttempt !== attempt)
                throw new Error('Preview cancelled');
            return { url: `${url}${endpoint.pathname}${endpoint.search}` };
        } catch {
            preview.stop();
            throw new BackendInputError('Preview is unavailable');
        }
    }

    async open(
        sender: WebContents,
        requestId: string,
        selection: RoutedWorkspaceSelection
    ): Promise<RoutedWorkspaceResult> {
        this.#stop(sender, 'cancelled');
        if (!this.#watched.has(sender)) {
            this.#watched.add(sender);
            sender.once('destroyed', () => this.#stop(sender, 'cancelled'));
            sender.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
                if (mainFrame && !inPlace) this.#stop(sender, 'cancelled');
            });
            sender.on('render-process-gone', () => this.#stop(sender, 'cancelled'));
        }
        const active: Active = {
            requestId,
            selection,
            context: this.service.createWorkspaceContext(),
            abort: new AbortController(),
        };
        this.#active.set(sender, active);
        const current = () => this.#active.get(sender) === active && !sender.isDestroyed();
        const unavailable = (status: Exclude<RoutedWorkspaceResult['status'], 'connected'>): RoutedWorkspaceResult => {
            if (current()) this.#stop(sender, status);
            return { requestId, status, ...(active.lastPlace && { lastPlace: active.lastPlace }) };
        };
        try {
            const connection = (await this.service.list()).find(c => c.id === selection.connectionId);
            if (!current()) return { requestId, status: active.ended ?? 'cancelled' };
            if (!connection || connection.status === 'signedOut' || connection.status === 'unauthorized')
                return unavailable('revoked');
            if (
                (connection.backendId && connection.backendId !== selection.backendId) ||
                (connection.user && connection.user.id !== selection.accountId)
            )
                return unavailable('revoked');
            // A restored selection can precede local backend readiness. Unknown identity is never an authorization grant,
            // but it is not a confirmed revocation either.
            if (!connection.backendId || !connection.user) return unavailable('offline');
            const selected = await this.service.selectWorkspace(selection.connectionId, selection.machineId);
            if (!current()) return { requestId, status: active.ended ?? 'cancelled' };
            if (selected.backendId !== selection.backendId || selected.userId !== selection.accountId)
                return unavailable('revoked');
            const chats = await this.service.request<BackendChat[]>({
                connectionId: selection.connectionId,
                method: 'GET',
                path: `/v1/spaces/${selection.spaceId}/chats`,
            });
            if (!current()) return { requestId, status: active.ended ?? 'cancelled' };
            if (!chats.ok) return unavailable(chats.status === 0 || chats.status >= 500 ? 'offline' : 'revoked');
            const chat = Array.isArray(chats.body) ? chats.body.find(c => c.id === selection.chatId) : undefined;
            if (!chat || chat.spaceId !== selection.spaceId || chat.machineId !== selection.machineId)
                return unavailable('missing');
            const workspace = await active.context.open(
                selected,
                status => {
                    if (current() && (status === 'offline' || status === 'revoked')) {
                        this.#stop(sender, status);
                    }
                },
                ['chat-binding']
            );
            if (!current()) return { requestId, status: active.ended ?? 'cancelled' };
            if (workspace.status !== 'connected' || !workspace.address)
                return unavailable(workspace.status === 'revoked' ? 'revoked' : 'offline');
            const address = workspace.address;
            const response = await fetch(
                `${address.url}/v1/spaces/${selection.spaceId}/chats/${selection.chatId}/binding${workspace.operations.includes('chat-binding-status') ? '/status' : ''}`,
                {
                    headers: { authorization: `Bearer ${address.token}` },
                    signal: AbortSignal.any([active.abort.signal, AbortSignal.timeout(10000)]),
                }
            );
            const binding = response.ok
                ? (workspace.operations.includes('chat-binding-status') ? parseChatBindingStatus : parseChatBinding)(
                      await response.json()
                  )
                : undefined;
            if (!current()) return { requestId, status: active.ended ?? 'cancelled' };
            if (!response.ok) return unavailable(response.status >= 500 ? 'offline' : 'revoked');
            if (!binding) return unavailable('not_ready');
            if (binding.state === 'missing-worktree')
                active.lastPlace = { machineId: selection.machineId, path: binding.workspace.path };
            if (binding.state !== 'ready') return unavailable(binding.state);
            active.lastPlace = { machineId: selection.machineId, path: binding.workspace?.path ?? binding.folder.path };
            active.ready = {
                requestId,
                status: 'connected',
                address: { url: address.url, token: address.token },
                operations: workspace.operations,
                binding,
            };
            return active.ready;
        } catch (error) {
            if (!current()) return { requestId, status: active.ended ?? 'cancelled' };
            return unavailable(
                error instanceof BackendInputError ||
                    (error instanceof Error && 'status' in error && error.status === 'unauthorized')
                    ? 'revoked'
                    : 'offline'
            );
        }
    }
}

export function registerRoutedWorkspaceIpc(
    ipc: Pick<IpcMain, 'handle'>,
    trusted: (event: IpcMainInvokeEvent) => void,
    service: BackendService
): void {
    const workspaces = new RoutedWorkspaces(service);
    ipc.handle(ROUTED_WORKSPACE_CHANNELS.open, (event, requestId: unknown, input: unknown) => {
        trusted(event);
        if (!id(requestId)) throw new BackendInputError('Invalid workspace request');
        return workspaces.open(event.sender, requestId, parseRoutedSelection(input));
    });
    ipc.handle(ROUTED_WORKSPACE_CHANNELS.preview, (event, requestId: unknown, name: unknown) => {
        trusted(event);
        if (!id(requestId) || typeof name !== 'string' || !name.trim() || name.length > 100)
            throw new BackendInputError('Invalid preview selection');
        return workspaces.openPreview(event.sender, requestId, name);
    });
    ipc.handle(ROUTED_WORKSPACE_CHANNELS.check, (event, requestId: unknown) => {
        trusted(event);
        if (!id(requestId)) throw new BackendInputError('Invalid workspace request');
        return workspaces.check(event.sender, requestId);
    });
    ipc.handle(ROUTED_WORKSPACE_CHANNELS.close, (event, requestId: unknown) => {
        trusted(event);
        if (!id(requestId)) throw new BackendInputError('Invalid workspace request');
        workspaces.close(event.sender, requestId);
    });
}
