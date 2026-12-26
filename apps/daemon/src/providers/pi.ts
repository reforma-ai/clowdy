import { commitMessageSetting } from '../engine/acp/catalog';
import { piModels } from './pi-models';
import { piCommitRecipe, piTitleRecipe } from './pi-text';
import { pullRequestFrom } from './pullRequestRecipe';

import type { ProbeContext, Provider, ProviderRead } from './types';

const PI_NOTE =
    'In Pi, use /login to connect a provider. Pi can run tools without approval. Question cards, structured workflow results and extension selections are unavailable';

/**
 * Pi lists a model only when it finds a credential for it (or defines the provider itself, a local model): a list with a model in it is the one answer Pi gives to whether it can write.
 * Then `signed-in` means that and no more. A file's presence cannot establish which model will work, so a list with none is `unknown` and never `signed-out`: Pi's chats run on what the
 * person has set up, and one with no model is for Pi's own message to say.
 */
async function piRead(context: ProbeContext): Promise<ProviderRead> {
    const listed = await piModels(context);

    return {
        signIn: {
            status: listed.models.length > 0 ? 'signed-in' : 'unknown',
            detail: PI_NOTE,
            detailMessage: { key: 'daemon_pi_note' },
        },
        usage: { state: 'unavailable', windows: [] },
    };
}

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
    wingetPackage: 'EarendilWorks.pi',
    updateGuide: 'https://github.com/earendil-works/pi/blob/stable/packages/coding-agent/README.md',
    spec: {
        id: 'pi',
        name: 'Pi',
        programs: ['pi'],
        // pi-acp drives the discovered Pi executable, not a separate copy on PATH.
        launch: { kind: 'package', package: 'pi-acp@0.0.35', pathEnv: 'PI_ACP_PI_COMMAND' },
        login: 'pi',
        compact: '/compact',
        planTools: 'cli',
        settings: [commitMessageSetting('Pi', true)],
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
    read: piRead,
    models: piModels,
    // Writes commit messages, pull request descriptions and chat titles with the model the person has in Pi (`pi-text.ts`), with the key `pi auth print-api-key` gives.
    gitTextPriority: 4,
    ownModel: true,
    commitMessage: { kind: 'process', recipe: piCommitRecipe },
    chatTitle: { kind: 'process', recipe: piTitleRecipe },
    pullRequest: pullRequestFrom(piCommitRecipe),
    permissions: {
        // The one preset Pi has, in plain words: `pi-acp` 0.0.35 never raises a permission request (measured with a shell command on 2026-12-02), so there is nothing to approve.
        presets: [
            {
                id: 'full',
                description:
                    'Pi does not ask before it runs a command or changes a file, so there is nothing to approve',
                descriptionMessage: { key: 'daemon_67095475da13' },
            },
        ],
        apply: () => ({ answer: 'ask' }),
    },
};
