import type { Provider } from './types';

/** Antigravity keeps its own conversations and account, independently of Gemini CLI. */
export const antigravity: Provider = {
    // The installer of the CLI page (`curl -fsSL https://antigravity.google/cli/install.sh | bash`; read, not run, on 2026-12-02): it copies `agy` to `~/.local/bin` and runs `agy install`.
    installer: { url: 'https://antigravity.google/cli/install.sh', shell: 'bash' },
    installGuide: 'https://antigravity.google/docs/getting-started?tab=cli',
    updateGuide: 'https://antigravity.google/docs/getting-started?tab=cli',
    async latestRelease(fetcher, signal) {
        const os = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : undefined;
        const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : undefined;
        // Linux has distinct musl and glibc manifests; an unverified libc stays unknown.
        if (!os || !arch) throw new Error('The Antigravity release platform is unknown');
        const url = `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}.json`;
        const response = await fetcher(url, { signal });
        if (!response.ok) throw new Error('Cannot read the Antigravity release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Antigravity release');
        return data.version;
    },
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
