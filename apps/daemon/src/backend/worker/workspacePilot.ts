import { classifyBackendWorkspaceRoute } from '@clowdy/protocol';

import type { WorkerMembership } from './store';

/** Only the daemon supplies this reader; no remote message contains a URL or credentials. */
export type WorkspacePilotRead = (operation: 'health' | 'snapshot', signal: AbortSignal) => Promise<unknown>;
export function connectWorkspacePilot(m: WorkerMembership, read: WorkspacePilotRead): () => void {
    let stopped = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const active = new Map<string, AbortController>();
    const cancel = () => {
        for (const c of active.values()) c.abort();
        active.clear();
    };
    const open = () => {
        socket = new WebSocket(`${m.url.replace(/^http/, 'ws')}/v1/workspace-worker/connect`, {
            headers: { authorization: `Bearer ${m.token}`, 'x-clowdy-backend-protocol': '1' },
            ...(m.ca && { tls: { ca: m.ca } }),
        } as unknown as string[]);
        const current = socket;
        let bound = false;
        socket.onmessage = async event => {
            try {
                if (typeof event.data !== 'string' || event.data.length > 4096) throw new Error();
                const msg = JSON.parse(event.data);
                if (msg.backendId !== m.backendId || msg.machineId !== m.machineId) throw new Error();
                if (bound && msg.type === 'cancel' && typeof msg.id === 'string') {
                    active.get(msg.id)?.abort();
                    return;
                }
                if (msg.type === 'bound' && !bound) {
                    bound = true;
                    current.send(
                        JSON.stringify({
                            type: 'ready',
                            backendId: m.backendId,
                            machineId: m.machineId,
                            operations: ['health', 'snapshot'],
                        })
                    );
                    return;
                }
                if (
                    !bound ||
                    msg.type !== 'read' ||
                    typeof msg.id !== 'string' ||
                    msg.id.length > 100 ||
                    active.has(msg.id) ||
                    active.size >= 8 ||
                    !['health', 'snapshot'].includes(msg.operation)
                )
                    throw new Error();
                if (!classifyBackendWorkspaceRoute('GET', `/v1/${msg.operation}`, 'http')) throw new Error();
                const controller = new AbortController();
                active.set(msg.id, controller);
                const timeout = setTimeout(() => controller.abort(), 5000);
                try {
                    const value = await read(msg.operation, controller.signal);
                    const response = JSON.stringify({ type: 'result', id: msg.id, ok: true, value });
                    if (Buffer.byteLength(response) > 1024 * 1024) throw new Error();
                    if (!controller.signal.aborted && current.readyState === WebSocket.OPEN) current.send(response);
                } catch {
                    if (current.readyState === WebSocket.OPEN)
                        current.send(JSON.stringify({ type: 'result', id: msg.id, ok: false }));
                } finally {
                    clearTimeout(timeout);
                    active.delete(msg.id);
                }
            } catch {
                current.close(4002);
            }
        };
        socket.onclose = () => {
            cancel();
            if (!stopped) retry = setTimeout(open, 500);
        };
    };
    open();
    return () => {
        stopped = true;
        clearTimeout(retry);
        cancel();
        socket.close(1001);
    };
}
