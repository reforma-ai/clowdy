import { dialog } from 'electron';

import type { RemoteEnvironment, RemoteStatus } from '../../shared/remote';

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

/** Asks what to do, as the app starts and before any window exists: try again, work on this Mac, or quit. */
export async function askAtLaunch(environment: RemoteEnvironment, status: RemoteStatus): Promise<LaunchChoice> {
    const { message, detail } = launchMessage(environment, status);
    const { response } = await dialog.showMessageBox({
        type: 'error',
        title: 'Clowdy',
        message,
        detail,
        buttons: ['Retry', 'Use this Mac', 'Quit'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
    });

    return response === 0 ? 'retry' : response === 1 ? 'local' : 'quit';
}
