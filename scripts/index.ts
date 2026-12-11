/**
 * Build or refresh the local CodeGraph index (`.codegraph/`) for this checkout.
 *
 *   ./clowdy index [--ensure]
 *
 * Skips in CI, Docker, or when `SKIP_CODEGRAPH=1` is set. Installs or upgrades the
 * `codegraph` CLI when needed without rewriting committed MCP configs.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const USAGE = 'Usage: ./clowdy index [--ensure]';
const INSTALL_URL = 'https://raw.githubusercontent.com/colbymchenry/codegraph/main/install.sh';

function isSkipped(): boolean {
    return process.env.SKIP_CODEGRAPH === '1' || process.env.CI === 'true' || existsSync('/.dockerenv');
}

function resolveBin(env: NodeJS.ProcessEnv): string | undefined {
    const localBin = path.join(
        homedir(),
        '.local',
        'bin',
        process.platform === 'win32' ? 'codegraph.exe' : 'codegraph'
    );
    if (existsSync(localBin)) return localBin;
    return Bun.which('codegraph', { PATH: env.PATH }) ?? undefined;
}

function withLocalBin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const localDir = path.join(homedir(), '.local', 'bin');
    const current = env.PATH ?? '';
    const entries = current.split(path.delimiter).filter(Boolean);
    if (entries.includes(localDir)) return env;
    return { ...env, PATH: [localDir, ...entries].join(path.delimiter) };
}

async function runForeground(cmd: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
    const child = Bun.spawn(cmd, {
        cwd,
        env,
        stdio: ['inherit', 'inherit', 'inherit'],
    });
    return child.exited;
}

async function installCodeGraph(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
    if (process.platform === 'win32') {
        console.error(
            'Automatic CodeGraph installation is not supported on Windows. Install `codegraph` manually and retry.'
        );
        process.exit(1);
    }

    console.log('Installing CodeGraph...');
    const code = await runForeground(['sh', '-c', `curl -fsSL ${INSTALL_URL} | sh`], cwd, env);
    if (code !== 0) {
        process.exit(code);
    }
}

export async function indexCommand(repoRoot: string, args: string[]): Promise<void> {
    if (args.includes('--help') || args.includes('-h')) {
        console.log(USAGE);
        return;
    }

    const ensure = args.length === 1 && args[0] === '--ensure';
    if (args.length > 0 && !ensure) {
        console.error(USAGE);
        process.exit(1);
    }

    if (isSkipped()) {
        return;
    }

    const env = withLocalBin(process.env);
    let bin = resolveBin(env);

    if (!bin) {
        await installCodeGraph(repoRoot, env);
        bin = resolveBin(env);
        if (!bin) {
            console.error('CodeGraph install failed. Ensure ~/.local/bin is on PATH, then retry.');
            process.exit(1);
        }
    } else {
        // Refresh would rewrite committed MCP configs with this machine's absolute path.
        const upgradeCode = await runForeground([bin, 'upgrade'], repoRoot, {
            ...env,
            CODEGRAPH_NO_INSTALL_REFRESH: '1',
        });
        if (upgradeCode !== 0) {
            process.exit(upgradeCode);
        }
        bin = resolveBin(env);
        if (!bin) {
            console.error('CodeGraph disappeared after upgrade.');
            process.exit(1);
        }
    }

    // `init` builds the initial index; `index` stops any running MCP daemon first to avoid SQLite lock contention.
    if (ensure || !existsSync(path.join(repoRoot, '.codegraph'))) {
        const initCode = await runForeground([bin, 'init', '--yes'], repoRoot, env);
        if (initCode === 0) return;
    }

    const indexCode = await runForeground([bin, 'index'], repoRoot, env);
    if (indexCode !== 0) {
        process.exit(indexCode);
    }
}
