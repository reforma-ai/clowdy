import type { Provider } from './types';

export const gemini: Provider = {
    spec: {
        id: 'gemini',
        name: 'Gemini CLI',
        programs: ['gemini'],
        launch: { kind: 'binary', args: ['--acp'] },
        login: 'gemini',
    },
    permissions: {
        presets: [
            { id: 'ask', description: 'Asks before edits and commands' },
            { id: 'accept-edits', description: 'Applies edits and asks before other actions' },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'full',
        apply: preset => ({
            ...(preset === 'ask' ? { mode: 'default' } : preset === 'accept-edits' ? { mode: 'autoEdit' } : {}),
            ...(preset !== 'full' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
