import { commitMessageSetting } from '../../engine/acp/catalog';
import { cursorAccount } from './account';
import { cursorCommitMessage } from './commitRecipe';
import { cursorModels } from './models';
import { cursorPullRequest } from './prRecipe';
import { cursorSubagents } from './subagents';

import type { Provider } from '../types';

export const cursor: Provider = {
    gitTextPriority: 2,
    pullRequest: { kind: 'comparison', outputLimitIsTooLarge: true, run: cursorPullRequest },
    commitMessage: { kind: 'custom', run: cursorCommitMessage },
    spec: {
        id: 'cursor',
        name: 'Cursor',
        questionToolTitles: ['MCP: tool'],
        programs: ['cursor-agent', 'agent'],
        launch: { kind: 'binary', args: ['acp'] },
        login: 'cursor-agent login',
        settings: [commitMessageSetting('Cursor')],
        // Verified on macOS only: the login is in the keychain, so it follows the person into the folder; the model every new process starts on and
        // the session history stay in it (research/cursor-isolation.md). On Windows and Linux the credential file is built from other variables, so the
        // login should survive too, but nobody has run it: a run there keeps the person's own folder (and its default model) until somebody does.
        isolation: { env: 'CURSOR_CONFIG_DIR', dir: 'cursor', platforms: ['darwin'] },
        clientMeta: { parameterizedModelPicker: true, subagents: {} },
        v1Subagents: cursorSubagents,
    },
    ...cursorAccount,
    models: cursorModels,
};
