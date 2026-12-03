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
    progress?: string;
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
        watch.progress = toast.queue.add({
            title: agent.name,
            message: watch.action === 'install' ? 'Installing…' : 'Updating…',
            type: 'info',
            spinner: true,
        });
    } else if (watch.visible && watch.progress) {
        toast.queue.close(watch.progress);
        watch.progress = undefined;
    }
}

export function operationWatch(root: RootStore, agent: AgentInfo, action: Action, accepted: boolean): Watch {
    const map = entries(root);
    const current = map.get(agent.id);
    if (current) return current;
    const watch: Watch = { action, accepted: false, visible: true };
    map.set(agent.id, watch);
    watch.unregister = root.onDispose(() => stopOperation(root, agent.id, watch));
    if (accepted) acceptOperation(root, agent.id, watch);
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
    if (watch.progress) toast.queue.close(watch.progress);
    entries(root).delete(id);
}

export function acceptOperation(root: RootStore, id: string, watch: Watch) {
    if (entries(root).get(id) !== watch || watch.accepted) return;
    watch.accepted = true;
    watch.onAccepted?.();
    const check = (agent: AgentInfo | undefined) => {
        const result = agent?.maintenance;
        if (
            root.agentsStatus !== 'ready' ||
            !agent ||
            !result ||
            result.action !== watch.action ||
            result.state === 'running'
        )
            return;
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
