import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';

import type { AgentMaintenance } from '@clowdy/protocol';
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

/** What an operation is on: a provider's client, or another program the app installs the same way (`GitHubStore`). `id` keys the operation, so it must not be another subject's. */
export interface Subject {
    id: string;
    name: string;
}

/** The subject as the daemon says it now: what a watch reads to see the operation end. */
export interface Watched {
    name: string;
    version?: string;
    maintenance?: AgentMaintenance;
}

/** What a watch reads while it waits for the end: the subject, and whether the app knows it. A provider's is `root.agents`. */
export type WatchSource = () => { subject: Watched | undefined; ready: boolean };

const watches = new WeakMap<object, Map<string, Watch>>();

function entries(scope: object) {
    let map = watches.get(scope);
    if (!map) watches.set(scope, (map = new Map()));
    return map;
}

function progress(watch: Watch, agent: Pick<Subject, 'name'>) {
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

export function operationWatch(
    root: RootStore,
    agent: Subject,
    action: Action,
    scope: object = root.transport ?? root
): Watch {
    const map = entries(scope);
    const current = map.get(agent.id);
    if (current) return current;
    const watch: Watch = { action, accepted: false, visible: true };
    map.set(agent.id, watch);
    watch.unregister = root.onDispose(() => stopOperation(root, agent.id, watch, scope));
    return watch;
}

export function showOperation(watch: Watch, agent: Pick<Subject, 'name'>, visible: boolean) {
    watch.visible = visible;
    progress(watch, agent);
}

export function stopOperation(root: RootStore, id: string, watch: Watch, scope: object = root.transport ?? root) {
    if (entries(scope).get(id) !== watch) return;
    watch.dispose?.();
    watch.unregister?.();
    watch.notify = undefined;
    watch.onAccepted = undefined;
    watch.onDropped = undefined;
    if (watch.progress) watch.progress.close();
    entries(scope).delete(id);
}

/** Ends a watch that has no result to report, and tells the card that shows its window, which may not be the one that sent the command. */
export function dropOperation(root: RootStore, id: string, watch: Watch, scope: object = root.transport ?? root) {
    if (entries(scope).get(id) !== watch) return;
    const dropped = watch.onDropped;
    stopOperation(root, id, watch, scope);
    dropped?.();
}

export function acceptOperation(
    root: RootStore,
    id: string,
    watch: Watch,
    source: WatchSource = () => ({
        subject: root.agents.find(agent => agent.id === id),
        ready: root.agentsStatus === 'ready',
    }),
    scope: object = root.transport ?? root
) {
    if (entries(scope).get(id) !== watch || watch.accepted) return;
    watch.accepted = true;
    watch.onAccepted?.();
    const check = ({ subject: agent, ready }: ReturnType<WatchSource>) => {
        if (!ready || !agent) return;
        const result = agent.maintenance;
        // The daemon starts an operation's record before it answers the command and keeps it after the end, so none left means the daemon was replaced meanwhile: the watch must not block the card for good.
        if (!result) {
            dropOperation(root, id, watch, scope);
            toast.error({
                title: agent.name,
                message:
                    watch.action === 'update'
                        ? m.desktop_update_did_not_finish()
                        : m.desktop_installation_did_not_finish(),
            });
            return;
        }
        if (result.action !== watch.action || result.state === 'running') return;
        const notify = watch.notify;
        stopOperation(root, id, watch, scope);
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
    watch.dispose = reaction(source, value => check(value));
    check(source());
}

export function currentOperation(root: RootStore, id: string, scope: object = root.transport ?? root) {
    return entries(scope).get(id);
}
