import { INTERACTIVE_SUBPROTOCOL } from '@clowdy/protocol';

/** Real native client of a disposable backend; callers own its lifecycle. */
export async function interactiveClient(url: string, token: string) {
    const socket = new WebSocket(url.replace(/^http/, 'ws') + '/v1/interactive', {
        protocols: [INTERACTIVE_SUBPROTOCOL],
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
    } as never);
    const pending = new Map<string, (frame: any) => void>();
    await new Promise<void>((resolve, reject) => {
        socket.onerror = () => reject(new Error('Socket upgrade failed'));
        socket.onmessage = event => {
            const frame = JSON.parse(String(event.data));
            if (frame.type === 'ready') resolve();
            else if (frame.id && (frame.type === 'response' || frame.type === 'error')) {
                pending.get(frame.id)?.(frame);
                pending.delete(frame.id);
            }
        };
    });
    return {
        socket,
        request(method: string, path: string, body?: unknown): Promise<any> {
            const id = crypto.randomUUID();
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error('No interactive answer'));
                }, 5000);
                pending.set(id, frame => {
                    clearTimeout(timer);
                    resolve(frame);
                });
                socket.send(
                    JSON.stringify({
                        v: 1,
                        type: 'request',
                        id,
                        lane: 'interactive',
                        method,
                        path,
                        ...(body !== undefined && { body }),
                    })
                );
            });
        },
    };
}
