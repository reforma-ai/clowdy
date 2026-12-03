import { runProgram } from '../process/run';

import type { AgentUsage } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead } from './types';

const SIGN_IN_PROMPT = /sign in/i;

/**
 * Whether somebody is signed in to Antigravity, from `agy models`, which lists the account's models and so asks Google (it makes no conversation and no model call). Signed out it
 * printed `Error: Please sign in to view available models` and exited 1 (1.5.22, 2026-12-02); a signed-in listing was not seen, so exit 0 is taken as the yes and its rows are not read.
 */
async function readAntigravity(context: ProbeContext): Promise<ProviderRead> {
    const usage = (): AgentUsage => ({
        state: 'unavailable',
        windows: [],
        detail: 'Antigravity shows its quota with agy usage once signed in',
    });
    const run = await runProgram(context.program, ['models'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });

    if (run.error || run.timedOut) {
        const detail = run.timedOut ? 'Antigravity did not answer in time' : 'Could not start Antigravity';

        return { signIn: { status: 'unknown', detail }, usage: usage() };
    }

    if (run.code === 0) {
        return { signIn: { status: 'signed-in' }, usage: usage() };
    }

    return SIGN_IN_PROMPT.test(`${run.stdout}\n${run.stderr}`)
        ? { signIn: { status: 'signed-out' }, usage: usage() }
        : { signIn: { status: 'unknown', detail: 'Antigravity could not list its models' }, usage: usage() };
}

/**
 * Antigravity keeps its own conversations and account, independently of Gemini CLI. Measured on 1.5.22 (macOS arm64, 2026-12-02; `.briefback/provider-trial/antigravity.md`), signed out:
 * everything past `initialize` needs a Google account, so the model list, the modes, the permission options, the titles and a compact command are not built (nothing of them was seen).
 *
 * The sign-in is not one the card can run: `agy acp --login` prints a Google link (and tries to open it), then waits for the person to paste the authorization code or the page's
 * address on its standard input, which the card has no field for, so the card shows the command for a terminal and declares no `login`.
 */
export const antigravity: Provider = {
    // The installer of the CLI page (`curl -fsSL https://antigravity.google/cli/install.sh | bash`; read and run on 2026-12-02 through the install button): it checks the download against the manifest's sha512,
    // copies `agy` to `~/.local/bin` (233 MB) and runs `agy install`, which appended `export PATH="$HOME/.local/bin:$PATH"` under a `# Added by Antigravity CLI installer` line to `~/.bashrc`, `~/.profile` and
    // `~/.bash_profile` (not the zsh files), and keeps a staging folder in `~/.cache/antigravity`.
    installer: { url: 'https://antigravity.google/cli/install.sh', shell: 'bash' },
    // `agy update` ("Checking for updates... ✓ You are already on the latest version.", exit 0, 1.5.22); it has no separate check, so the vendor's list says whether one exists.
    updater: { args: ['update'] },
    read: readAntigravity,
    freshMs: 10 * 60_000,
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
        // In a terminal: it prints the Google link, then asks for the code the page shows.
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
