import { errorMessage } from '@clowdy/lib';

/** What the main process said, without the wrapper Electron puts around an error that crossed the bridge (`Error invoking remote method 'desktop:remote-save': Error: <message>`). */
export function reasonOf(error: unknown): string {
    const message = errorMessage(error, 'Something went wrong');

    return message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '');
}
