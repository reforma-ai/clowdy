import type { WorkspaceBinding } from '../../stores/WorkspaceBinding';

type Target = Pick<WorkspaceBinding, 'uiProjectId' | 'daemonId' | 'nativeProjectId'>;

const keyOf = ({ uiProjectId, daemonId, nativeProjectId }: Target) =>
    JSON.stringify([uiProjectId, daemonId, nativeProjectId]);
const listeners = new Set<() => void>();
let pending: { key: string; url: string } | undefined;

/** Keep one link while the selected device's Browser panel is opening. */
export function openHostedBrowserLink(target: Target, url: string): void {
    pending = { key: keyOf(target), url };
    for (const listener of listeners) listener();
}

export function keepHostedBrowserLinkFor(target?: Target): void {
    if (pending && (!target || pending.key !== keyOf(target))) pending = undefined;
}

export function onHostedBrowserLink(target: Target, open: (url: string) => void): () => void {
    const key = keyOf(target);
    const consume = () => {
        if (!listeners.has(consume) || pending?.key !== key) return;
        const { url } = pending;
        pending = undefined;
        open(url);
    };
    listeners.add(consume);
    // The first mounting effect may be cleaned up immediately in development.
    queueMicrotask(consume);
    return () => listeners.delete(consume);
}
