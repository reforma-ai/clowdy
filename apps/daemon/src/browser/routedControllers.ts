import { BROWSER_CONTRACT_VERSION, remoteBrowserPlaceSchema } from '@clowdy/protocol';

import { RemoteBrowserControllerRegistry } from '../backend/worker/remoteBrowserControl';

import type { RemoteBrowserPlace } from '@clowdy/protocol';
import type {
    RemoteBrowserControlBinder,
    RemoteBrowserControllerSession,
} from '../backend/worker/remoteBrowserControl';
import type { BrowserBroker, BrowserConnection } from './broker';
import type { HostedExecution, HostedExecutions } from './hostedExecution';

interface ControllerLease {
    execution: HostedExecution;
    place: RemoteBrowserPlace;
    assertCurrent(): void;
}

/** Connects authenticated worker sessions to the existing broker without taking its local controller slot. */
export class RoutedBrowserControllers {
    readonly registry = new RemoteBrowserControllerRegistry();
    private readonly sessions = new WeakMap<
        RemoteBrowserControllerSession,
        {
            connection: BrowserConnection;
            leases: Map<string, ControllerLease>;
        }
    >();
    private readonly activated = new WeakSet<HostedExecution>();

    constructor(private readonly broker: BrowserBroker) {}

    readonly bind: RemoteBrowserControlBinder = session =>
        this.registry.bind(session, () => {
            const leases = new Map<string, ControllerLease>();
            const connection: BrowserConnection = {
                send: message => {
                    if (message.type === 'native-computer' || message.type === 'native-computer-cancel')
                        throw new Error('Remote controller only accepts browser actions');
                    const lease = leases.get(message.leaseId);
                    if (!lease) throw new Error('Browser controller lease is unavailable');
                    if (message.type === 'end') {
                        session.send(message);
                        return;
                    }
                    lease.assertCurrent();
                    if (message.type === 'action') {
                        const { execution, place } = lease;
                        if (
                            message.runId !== execution.owner.runId ||
                            message.chatId !== execution.owner.chatId ||
                            message.spaceId !== execution.projectId
                        )
                            throw new Error('Browser controller scope changed');
                        session.send({ ...message, place });
                    } else session.send(message);
                },
                close: () => session.close(),
            };
            this.sessions.set(session, { connection, leases });
            return {
                onResult: message =>
                    this.broker.reply(connection, message.leaseId, message.actionId, message.result, message.error),
                onState: message => this.broker.state(connection, message.leaseId, message.state),
                onClose: () => {
                    this.sessions.delete(session);
                    this.broker.disconnect(connection);
                    leases.clear();
                },
            };
        });

    activate(
        executions: Pick<HostedExecutions, 'assertCurrent'>,
        execution: HostedExecution,
        signal: AbortSignal
    ): void {
        executions.assertCurrent(execution, signal);
        const session = execution.routedController;
        const bound = session && this.sessions.get(session);
        const hello = session?.hello;
        if (!session || !bound || hello?.version !== BROWSER_CONTRACT_VERSION || !hello.actions.includes('open'))
            throw new Error('Browser controller is unavailable');
        const assertCurrent = () => {
            executions.assertCurrent(execution, execution.lifetime);
            session.signal.throwIfAborted();
        };
        assertCurrent();
        if (this.activated.has(execution)) return;
        const place = remoteBrowserPlaceSchema.parse(execution.place);
        this.broker.selectScopedController(execution.owner, {
            connection: bound.connection,
            hello,
            projectId: execution.projectId,
            place,
            lifetime: execution.lifetime,
            assertCurrent,
            bindLease: leaseId => {
                assertCurrent();
                bound.leases.set(leaseId, { execution, place, assertCurrent });
                return {
                    assertResult: assertCurrent,
                    release: () => bound.leases.delete(leaseId),
                };
            },
        });
        this.activated.add(execution);
    }
}
