import { piModels } from './pi-models';

import type { Provider } from './types';

export const pi: Provider = {
    spec: {
        id: 'pi',
        name: 'Pi',
        programs: ['pi'],
        // pi-acp drives the discovered Pi executable, not a separate copy on PATH.
        launch: { kind: 'package', package: 'pi-acp@0.0.35', pathEnv: 'PI_ACP_PI_COMMAND' },
        login: 'pi',
        compact: '/compact',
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
