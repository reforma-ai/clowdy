import type { Provider } from './types';

export const hermes: Provider = {
    // `hermes update` (the "Updating" page of the Hermes docs: it refuses Docker, Nix and apt installs and says why; not run on a machine with Hermes yet).
    updater: { args: ['update'] },
    installGuide: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
    updateGuide: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
    spec: {
        id: 'hermes',
        name: 'Hermes Agent',
        programs: ['hermes'],
        launch: { kind: 'binary', args: ['acp'] },
        login: 'hermes login',
        compact: '/compress',
    },
    permissions: {
        presets: [
            { id: 'ask', description: 'Asks before supported file edits and other actions that need approval' },
            {
                id: 'accept-edits',
                description: 'Accepts supported workspace and temporary file edits, asks about sensitive paths',
            },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'full',
        apply: preset => ({
            ...(preset === 'ask' ? { mode: 'ask' } : preset === 'accept-edits' ? { mode: 'workspace_session' } : {}),
            ...(preset !== 'full' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
