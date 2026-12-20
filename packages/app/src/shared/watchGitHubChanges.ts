import type { Transport } from '../daemon/transport';

/** Follow from a current snapshot, not the oldest (possibly pruned) event. Read again after resync to cover missed changes. */
export function watchGitHubChanges(transport: Transport, refresh: () => void, changed = refresh): () => void {
    let active = true;
    let followed = false;
    let unsubscribe: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const reconnect = () => {
        unsubscribe?.();
        unsubscribe = undefined;
        if (!active || retry !== undefined) return;
        retry = setTimeout(() => {
            retry = undefined;
            void connect();
        }, 1000);
    };
    const connect = async () => {
        try {
            const { cursor } = await transport.getRootSnapshot();
            if (!active) return;
            unsubscribe = transport.subscribe(
                cursor,
                event => {
                    if (event.data.type === 'github.changed') changed();
                },
                status => {
                    if (status === 'resync') reconnect();
                }
            );
            if (followed) changed();
            else refresh();
            followed = true;
        } catch {
            if (active) {
                refresh();
                reconnect();
            }
        }
    };
    void connect();
    return () => {
        active = false;
        clearTimeout(retry);
        unsubscribe?.();
    };
}
