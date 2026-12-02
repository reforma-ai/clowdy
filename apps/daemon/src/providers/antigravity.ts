import type { Provider } from './types';

/** Antigravity keeps its own conversations and account, independently of Gemini CLI. */
export const antigravity: Provider = {
    installGuide: 'https://antigravity.google/docs/getting-started?tab=cli',
    updateGuide: 'https://antigravity.google/docs/getting-started?tab=cli',
    spec: {
        id: 'antigravity',
        name: 'Antigravity',
        programs: ['agy'],
        installDirs: ['AppData/Local/agy/bin'],
        launch: { kind: 'binary', args: ['acp', '--process-per-session'] },
        login: 'agy acp --login',
        scrub: [/^GEMINI_API_KEY$/i, /^GOOGLE_API_KEY$/i],
    },
    permissions: {
        presets: [
            {
                id: 'ask',
                description: 'Asks about permission requests; Antigravity rules may allow actions without asking',
            },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'ask',
        apply: preset => ({
            ...(preset === 'ask' && { mode: 'default', strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
