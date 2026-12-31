import { pullRequestFrom } from '../pullRequestRecipe';
import { readCheckJson } from '../updater';
import { grokAccount } from './account';
import { grokCommitRecipe, grokTitleRecipe } from './text';

import type { Provider } from '../types';

export const grok: Provider = {
    spec: {
        id: 'grok',
        name: 'Grok Build',
        programs: ['grok'],
        launch: { kind: 'binary', args: ['agent', 'stdio'] },
        // Takes away its own `ask_user_question` (`features.ask_user_question` in its config reference, 2.0.31; not seen in a signed-in run).
        env: { GROK_ASK_USER_QUESTION: '0' },
        // Its docs list `image_gen` and `image_edit`; not run here, nobody was signed in.
        ownImages: true,
        login: 'grok login --device-auth',
    },
    // `grok update --check --json` says whether a newer release exists and `grok update` installs it, whichever way Grok was installed.
    updater: { args: ['update'], check: { args: ['update', '--check', '--json'], read: readCheckJson } },
    installer: { url: 'https://x.ai/cli/unified/install.sh', shell: 'bash' },
    windowsInstaller: { url: 'https://x.ai/cli/unified/install.ps1' },
    installGuide: 'https://github.com/xai-org/grok-build#installing-the-released-binary',
    // Writes commit messages, pull request descriptions and chat titles with the person's own Grok sign-in, in a home of its own and with no tool (`text.ts`).
    gitTextPriority: 5,
    commitMessage: { kind: 'process', recipe: grokCommitRecipe },
    chatTitle: { kind: 'process', recipe: grokTitleRecipe },
    pullRequest: pullRequestFrom(grokCommitRecipe),
    ...grokAccount,
};
