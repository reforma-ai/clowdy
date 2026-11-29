import { dialog } from 'electron';

import { type LaunchChoice, launchMessage } from './launch';

import type { RemoteEnvironment, RemoteStatus } from '../../shared/remote';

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
