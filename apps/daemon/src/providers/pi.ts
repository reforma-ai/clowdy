import { piModels } from './pi-models';

import type { Provider } from './types';

export const pi: Provider = {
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
        presets: [{ id: 'full', description: 'Pi can run tools without asking for approval' }],
        default: 'full',
        apply: () => ({ answer: 'ask' }),
    },
};
