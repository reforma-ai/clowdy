import { toast } from '@clowdy/components/Toast';
import { reaction } from 'mobx';

import type { AgentInfo } from '@clowdy/protocol';
import type { RootStore } from '../../../stores';

type Action = 'install' | 'update';
type Watch = {
    action: Action;
    accepted: boolean;
    visible: boolean;
    notify?: (success: boolean) => void;
    onAccepted?: () => void;
    /** The operation ended with nothing to show (the daemon refused the start, or lost its record): whichever card shows the window drops it. */
    onDropped?: () => void;
    progress?: ReturnType<typeof toast.progress>;
    dispose?: () => void;
    unregister?: () => void;
};

const watches = new WeakMap<RootStore, Map<string, Watch>>();

function entries(root: RootStore) {
    let map = watches.get(root);
    if (!map) watches.set(root, (map = new Map()));
    return map;
}

function progress(watch: Watch, agent: AgentInfo) {
    if (!watch.visible && !watch.progress) {
        watch.progress = toast.progress({
            title: agent.name,
            total: 1,
            initialValue: null,
            format: () => (watch.action === 'install' ? 'Installing…' : 'Updating…'),
        });
    } else if (watch.visible && watch.progress) {
        watch.progress.close();
        watch.progress = undefined;
    }
}

export function operationWatch(root: RootStore, agent: AgentInfo, action: Action): Watch {
    const map = entries(root);
    const current = map.get(agent.id);
    if (current) return current;
    const watch: Watch = { action, accepted: false, visible: true };
    map.set(agent.id, watch);
    watch.unregister = root.onDispose(() => stopOperation(root, agent.id, watch));
    return watch;
}

export function showOperation(watch: Watch, agent: AgentInfo, visible: boolean) {
    watch.visible = visible;
    progress(watch, agent);
}

export function stopOperation(root: RootStore, id: string, watch: Watch) {
    if (entries(root).get(id) !== watch) return;
    watch.dispose?.();
    watch.unregister?.();
    watch.notify = undefined;
    watch.onAccepted = undefined;
    watch.onDropped = undefined;
    if (watch.progress) watch.progress.close();
    entries(root).delete(id);
}

/** Ends a watch that has no result to report, and tells the card that shows its window, which may not be the one that sent the command. */
export function dropOperation(root: RootStore, id: string, watch: Watch) {
    if (entries(root).get(id) !== watch) return;
    const dropped = watch.onDropped;
    stopOperation(root, id, watch);
    dropped?.();
}

export function acceptOperation(root: RootStore, id: string, watch: Watch) {
    if (entries(root).get(id) !== watch || watch.accepted) return;
    watch.accepted = true;
    watch.onAccepted?.();
    const check = (agent: AgentInfo | undefined) => {
        if (root.agentsStatus !== 'ready' || !agent) return;
        const result = agent.maintenance;
        // The daemon starts an operation's record before it answers the command and keeps it after the end, so none left means the daemon was replaced meanwhile: the watch must not block the card for good.
        if (!result) {
            dropOperation(root, id, watch);
            toast.error({
                title: agent.name,
                message: watch.action === 'update' ? 'Update did not finish' : 'Installation did not finish',
            });
            return;
        }
        if (result.action !== watch.action || result.state === 'running') return;
        const notify = watch.notify;
        stopOperation(root, id, watch);
        if (result.state === 'failed') {
            if (!watch.visible) toast.error({ title: agent.name, message: result.message });
            notify?.(false);
        } else {
            toast.success({
                title: agent.name,
                message:
                    result.message ||
                    (watch.action === 'update'
                        ? `Updated${agent.version ? ` to ${agent.version}` : ''}`
                        : `Installed${agent.version ? ` ${agent.version}` : ''}`),
            });
            notify?.(true);
        }
    };
    watch.dispose = reaction(
        () => ({ agent: root.agents.find(agent => agent.id === id), status: root.agentsStatus }),
        value => check(value.agent)
    );
    check(root.agents.find(agent => agent.id === id));
}

export function currentOperation(root: RootStore, id: string) {
    return entries(root).get(id);
}
