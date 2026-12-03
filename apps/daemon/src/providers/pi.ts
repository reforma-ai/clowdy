import { piModels } from './pi-models';

import type { Provider } from './types';

export const pi: Provider = {
    managedNpm: {
        package: '@earendil-works/pi-coding-agent',
        binary: 'pi',
        initialVersion: '1.0.0',
        minNode: '22.19.0',
        releaseOwnedOnly: true,
    },
    async latestRelease(fetcher, signal, installedVersion) {
        if (installedVersion?.split('.')[0] !== '1') throw new Error('Unknown Pi release line');
        const response = await fetcher('https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/latest', {
            signal,
        });
        if (!response.ok) throw new Error('Cannot read the Pi release');
        const data: unknown = await response.json();
        if (
            !data ||
            typeof data !== 'object' ||
            !('version' in data) ||
            typeof data.version !== 'string' ||
            !data.version.startsWith('1.')
        )
            throw new Error('Invalid Pi release');
        return data.version;
    },
    // `pi update --self` updates Pi alone, not its packages (the README of the coding agent; not run on a machine with Pi yet).
    updater: { args: ['update', '--self'] },
    installGuide: 'https://github.com/earendil-works/pi/blob/stable/packages/coding-agent/README.md',
    updateGuide: 'https://github.com/earendil-works/pi/blob/stable/packages/coding-agent/README.md',
    spec: {
        id: 'pi',
        name: 'Pi',
        programs: ['pi'],
        // pi-acp drives the discovered Pi executable, not a separate copy on PATH.
        launch: { kind: 'package', package: 'pi-acp@0.0.35', pathEnv: 'PI_ACP_PI_COMMAND' },
        login: 'pi',
        compact: '/compact',
        // pi-acp represents extension selections as approval requests, but the approval UI cannot show their choices.
        cancelPermissionRequest: ({ toolCall }) =>
            !!(
                toolCall.toolCallId?.startsWith('pi-ui-') &&
                toolCall.rawInput &&
                typeof toolCall.rawInput === 'object' &&
                'method' in toolCall.rawInput &&
                toolCall.rawInput.method === 'select'
            ),
    },
    // Pi's sign-in is a menu inside the program (`/login`, one entry for each vendor), and `pi auth login <provider>` refuses to run without a terminal: a terminal on the host runs `pi`.
    terminalLogin: { args: [] },
    // Pi supports multiple credentials and extensions. A file's presence cannot establish which model will work.
    read: async () => ({
        signIn: {
            status: 'unknown',
            detail: 'In Pi, use /login to connect a provider. Pi can run tools without approval. Question cards, structured workflow results and extension selections are unavailable',
        },
        usage: { state: 'unavailable', windows: [] },
    }),
    models: piModels,
    permissions: {
        // The one preset Pi has, in plain words: `pi-acp` 0.0.35 never raises a permission request (measured with a shell command on 2026-12-02), so there is nothing to approve.
        presets: [
            {
                id: 'full',
                description:
                    'Pi does not ask before it runs a command or changes a file, so there is nothing to approve',
            },
        ],
        default: 'full',
        apply: () => ({ answer: 'ask' }),
    },
};
