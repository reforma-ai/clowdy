import { commitMessageSetting } from '../../engine/acp/catalog';
import { cursorAccount } from './account';
import { cursorCommitMessage } from './commitRecipe';
import { cursorImages } from './image';
import { cursorModels } from './models';
import { cursorNativeImages } from './native-images';
import { cursorPullRequest } from './prRecipe';
import { cursorSubagents } from './subagents';
import { cursorChatTitle } from './titleRecipe';
import { readCursorAbout } from './update';

import type { Provider } from '../types';

export const cursor: Provider = {
    windowsInstaller: { url: 'https://cursor.com/install?win32=true' },
    windowsPrograms: ['cursor-agent.exe', 'cursor-agent.ps1', 'cursor-agent'],
    windowsInstallGuide:
        'https://forum.cursor.com/t/native-windows-build-of-cursor-cli-without-wsl-requirement/150073/4',
    // `cursor-agent update` (its `--help`: "Update Cursor Agent to the latest version"; run without `--channel`, which would move the copy to another channel), and
    // `cursor-agent about --format json` as its check (`readCursorAbout`).
    updater: { args: ['update'], check: { args: ['about', '--format', 'json'], read: readCursorAbout } },
    gitTextPriority: 2,
    pullRequest: { kind: 'comparison', outputLimitIsTooLarge: true, run: cursorPullRequest },
    commitMessage: { kind: 'custom', run: cursorCommitMessage },
    chatTitle: { kind: 'custom', run: cursorChatTitle },
    images: cursorImages,
    spec: {
        id: 'cursor',
        name: 'Cursor',
        questionToolTitles: ['MCP: tool'],
        programs: ['cursor-agent', 'agent'],
        // Cursor opens no session in a folder it was not told to trust, and over ACP it has no way to ask. A folder a run works in is one the person gave Clowdy (or a worktree or clone of
        // it), so it is trusted (checked on 2026.12.23). The permission preset decides what the agent may do there, as before.
        launch: { kind: 'binary', args: ['--trust', 'acp'] },
        ownImages: true,
        nativeImages: cursorNativeImages,
        login: 'cursor-agent login',
        planTools: 'cli',
        settings: [commitMessageSetting('Cursor')],
        // Verified on macOS only: the login is in the keychain, so it follows the person into the folder; the model every new process starts on and
        // the session history stay in it (research/cursor-isolation.md). On Windows and Linux the credential file is built from other variables, so the
        // login should survive too, but nobody has run it: a run there keeps the person's own folder (and its default model) until somebody does.
        isolation: { env: 'CURSOR_CONFIG_DIR', dir: 'cursor', platforms: ['darwin'] },
        clientMeta: { parameterizedModelPicker: true, subagents: {} },
        v1Subagents: cursorSubagents,
        // Cursor has no switch for its own `AskQuestion` over ACP. The question comes as a permission request with an answer in each option, so allowing it would answer
        // for the person: it is dismissed, Cursor tells the model so, and the model goes on (read in the bundle of 2026.12.23).
        cancelPermissionRequest: ({ options }) => options.some(option => option.optionId === '__ask_question_skip__'),
    },
    ...cursorAccount,
    models: cursorModels,
};
