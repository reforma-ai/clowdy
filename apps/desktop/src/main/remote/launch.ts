import type { RemoteEnvironment, RemoteStatus } from '../../shared/remote';
import type { RemoteService } from './service';

export type LaunchChoice = 'retry' | 'local' | 'quit';

/** What the person reads when the environment they left active could not be reached as the app starts. */
export function launchMessage(
    environment: RemoteEnvironment,
    status: RemoteStatus
): { message: string; detail: string } {
    const message = `Could not connect to ${environment.name}`;

    switch (status.state) {
        case 'failed':
            return { message, detail: status.message };
        case 'needs-trust':
            return {
                message: `${environment.name} needs its host key trusted`,
                detail: `Its key is ${status.keyType} ${status.fingerprint}. Use this Mac for now, then trust the host in Settings under Environments.`,
            };
        case 'reconnecting':
            return { message, detail: status.reason };
        default:
            return { message, detail: 'The connection did not come up in time' };
    }
}

export interface LaunchOptions {
    /** How long a connection may take before the person is asked. */
    timeoutMs: number;
    /** Puts the question to the person: no window exists yet, so it is a message box of its own. */
    ask: (environment: RemoteEnvironment, status: RemoteStatus) => Promise<LaunchChoice>;
}

/**
 * The remote environment the app was left on, at launch: connected, or the person decides, since no window exists yet to show
 * the trouble in. Retry connects again; Use this Mac leaves the environment and goes on with the local daemon; Quit ends the launch.
 * Resolves false for quit.
 */
export async function settleAtLaunch(
    remote: Pick<RemoteService, 'state' | 'retry' | 'disconnect'>,
    first: RemoteStatus,
    { timeoutMs, ask }: LaunchOptions
): Promise<boolean> {
    let status = first;

    for (;;) {
        const { activeId, environments } = remote.state();
        const environment = environments.find(candidate => candidate.id === activeId);

        // Nothing remote was active, or it is up.
        if (!environment || status.state === 'connected') return true;

        const choice = await ask(environment, status);

        if (choice === 'quit') return false;

        if (choice === 'local') {
            await remote.disconnect();

            return true;
        }

        status = await remote.retry(timeoutMs);
    }
}
