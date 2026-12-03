import { readCheckJson } from '../updater';
import { grokAccount } from './account';

import type { Provider } from '../types';

export const grok: Provider = {
    spec: {
        id: 'grok',
        name: 'Grok Build',
        programs: ['grok'],
        launch: { kind: 'binary', args: ['agent', 'stdio'] },
        login: 'grok login --device-auth',
    },
    // `grok update --check --json` says whether a newer release exists and `grok update` installs it, whichever way Grok was installed.
    updater: { args: ['update'], check: { args: ['update', '--check', '--json'], read: readCheckJson } },
    installer: { url: 'https://x.ai/cli/install.sh', shell: 'bash' },
    ...grokAccount,
};
