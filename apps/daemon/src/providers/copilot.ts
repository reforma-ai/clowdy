import type { Provider } from './types';

export const copilot: Provider = {
    managedNpm: {
        package: '@github/copilot',
        binary: 'copilot',
        requireNoInstallScripts: true,
        managedEnv: { COPILOT_AUTO_UPDATE: 'false' },
        note: 'Managed Copilot disables automatic CLI and first-party plugin updates',
    },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://registry.npmjs.org/@github%2fcopilot/latest', { signal });
        if (!response.ok) throw new Error('Cannot read the Copilot release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Copilot release');
        return data.version;
    },
    // `copilot update`: "Download and install the latest version" (the command reference of GitHub Docs; not run on a machine with Copilot yet).
    updater: { args: ['update'] },
    installGuide: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    updateGuide: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    spec: {
        id: 'copilot',
        name: 'GitHub Copilot CLI',
        programs: ['copilot'],
        launch: { kind: 'binary', args: ['--acp'] },
    },
};
