import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { daemonAgentsState, useTargetTransport } from '../../../stores/daemonScope';
import { acceptOperation, currentOperation, dropOperation, operationWatch, showOperation } from './operationWatch';

import type { AgentMaintenance } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';
import type { Subject, WatchSource } from './operationWatch';

type Action = 'install' | 'update';

/**
 * The install or update a card started, or opened while it ran. `accepted`: the daemon took the command, so from now on `maintenance` is this operation's and not what an earlier one left
 * there (the app fetches its state as new objects each time, so an old result looks new). `watching`: it has not ended, so its end closes the window with a toast.
 */
interface Operation {
    id: number;
    action: Action;
    accepted: boolean;
    watching: boolean;
}

/**
 * The window and the watch of one install or update, for the card of what is being installed (a provider's, or `git` and `gh` of the GitHub block): the press that starts it, its window
 * (`showUpdate`), the progress toast that stands in for the window while it is closed, and the toast of its end. `subject.maintenance` is the operation as the daemon says it; `source` tells the
 * watch where to read it while the card is away (a provider's is `root.agents`).
 */
export function useOperation(
    subject: Subject & { maintenance?: AgentMaintenance },
    source?: WatchSource,
    target?: Transport
) {
    const root = useRootStore();
    const fallbackTransport = useTargetTransport();
    const transport = target ?? fallbackTransport;
    const scope = transport;
    const [showUpdate, setShowUpdate] = useState(false);
    const [operation, setOperation] = useState<Operation>();
    const operationId = useRef(0);
    const starting = useRef(false);
    const watched = currentOperation(root, subject.id, scope);
    const subjectRef = useRef(subject);
    subjectRef.current = subject;
    // Until the daemon has taken the command the card knows nothing of the operation: what it holds is the last one's, which the window must not show.
    const fresh = !operation || operation.accepted;
    const maintenance = fresh ? subject.maintenance : undefined;
    const resolvedSource: WatchSource =
        source ??
        (() => {
            const state = daemonAgentsState(root, transport);
            return {
                subject: state.agents.find(agent => agent.id === subject.id),
                ready: state.status === 'ready',
            };
        });

    useEffect(() => {
        return () => {
            const watch = currentOperation(root, subject.id, scope);
            if (watch) {
                watch.notify = undefined;
                watch.onAccepted = undefined;
                watch.onDropped = undefined;
                showOperation(watch, subjectRef.current, false);
            }
        };
    }, [root, scope, subject.id]);

    const attach = (watch: ReturnType<typeof operationWatch>) => {
        watch.onAccepted = () =>
            setOperation(current => (current?.watching ? { ...current, accepted: true } : current));
        watch.notify = success => {
            setOperation(current => (current ? { ...current, watching: false } : current));
            if (success) setShowUpdate(false);
        };
        watch.onDropped = () => {
            setOperation(undefined);
            setShowUpdate(false);
        };
    };
    const begin = (action: Action, accepted: boolean) => {
        const id = ++operationId.current;
        const watch = operationWatch(root, subject, action, scope);
        attach(watch);
        setOperation({ id, action, accepted, watching: true });
        setShowUpdate(true);
        showOperation(watch, subject, true);
        if (accepted && !watch.accepted) acceptOperation(root, subject.id, watch, resolvedSource, scope);
        return { id, watch };
    };

    return {
        /** Whether the window of the operation is open. */
        showUpdate,
        operation,
        /** The operation this card started or opened, as the daemon says it; nothing until the daemon has taken the command. */
        maintenance,
        /** The operation was started and the daemon has not said yet that it ended, or the card was told it has not taken the command. */
        fresh,
        /** The operation the app is watching for this subject, from any card: set from the press until its end. */
        watched,
        /** Starts an operation: the window opens at once, `send` sends the command (true: the daemon took it), and the watch follows it to its end. */
        async start(action: Action, send: () => Promise<boolean>) {
            if (
                starting.current ||
                subject.maintenance?.state === 'running' ||
                currentOperation(root, subject.id, scope)
            )
                return;
            starting.current = true;
            const { watch } = begin(action, false);
            const taken = await send();
            starting.current = false;
            if (taken) acceptOperation(root, subject.id, watch, resolvedSource, scope);
            else dropOperation(root, subject.id, watch, scope);
        },
        /** Opens the window of the operation that runs, or the last one's. */
        open() {
            const watch = currentOperation(root, subject.id, scope);
            if (watch) {
                attach(watch);
                setOperation({
                    id: ++operationId.current,
                    action: watch.action,
                    accepted: watch.accepted,
                    watching: true,
                });
                showOperation(watch, subject, true);
                setShowUpdate(true);
            } else if (subject.maintenance?.state === 'running') begin(subject.maintenance.action, true);
            else setShowUpdate(true);
        },
        changeOpen(visible: boolean) {
            setShowUpdate(visible);
            const watch = currentOperation(root, subject.id, scope);
            if (watch) showOperation(watch, subject, visible);
        },
    };
}
