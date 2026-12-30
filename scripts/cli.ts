/**
 * The `./clowdy` command line.
 *
 *   ./clowdy dev [electron args]   Run the desktop app, rebuilding and reloading as you edit.
 *   ./clowdy build [mac|win]       Build the unpacked desktop app for an OS (default: this one).
 *   ./clowdy sync icons [...]      Pull the icon packs from Figma into `packages/icons`.
 *   ./clowdy index [--ensure]      Build or refresh the local CodeGraph index.
 *   ./clowdy worktree add|remove   Extra checkout for work that should not share the working branch.
 *   ./clowdy licenses              Regenerate THIRD-PARTY-LICENSES.md from the production dependencies.
 *   ./clowdy server build|install  The Linux server package: build it, or install it on a host over ssh.
 *
 * `bun run clowdy <command>` does the same where `./clowdy` cannot run, such as Windows.
 */
import path from 'node:path';

import { indexCommand } from './index';
import { licensesCommand } from './licenses';
import { serverCommand } from './server';
import { worktreeCommand } from './worktree';

const root = path.resolve(import.meta.dir, '..');
const [command, ...args] = process.argv.slice(2);

const HELP = `Usage: ./clowdy <command>

Commands:
  dev [electron args]   Run the desktop app; the renderer is rebuilt and the window reloads as you edit, main and preload restart the app
  build [mac|win]       Build the unpacked desktop app into apps/desktop/release (default: this OS; mac needs a Mac)
  sync icons [pack ...]  Pull icon packs from Figma into packages/icons (--list, --json, auth, --help)
  index [--ensure]      Build or refresh the local CodeGraph index (.codegraph/)
  worktree add <slug> [--from <ref>]  New checkout at ../clowdy-<slug> on <nickname>/<slug> from origin/main, fetched first (or from <ref>, such as next)
  worktree remove <slug>  Remove that checkout. Refuses uncommitted work
  licenses              Regenerate THIRD-PARTY-LICENSES.md: the npm packages that ship in the app, plus the hand-written entries of scripts/licenses-extra.md
  server build [linux-x64|linux-arm64] [--version <v>]  Build the Linux server package into apps/daemon/dist/server (default: this machine's architecture)
  server install <user@host> [--port <n>] [--identity <key>]  Build the package for that host's architecture, copy it over ssh, run its installer
  mobile <dev|build|sync|ios|android>  Develop, build, sync or open the Capacitor mobile app
  help                  Show this help

Examples:
  ./clowdy dev
  ./clowdy build
  ./clowdy build win
  ./clowdy sync icons
  ./clowdy sync icons 16
  ./clowdy index
  ./clowdy worktree add auth-refresh
  ./clowdy licenses
  ./clowdy server build linux-arm64
  ./clowdy server install me@build-host --identity ~/.ssh/id_ed25519
`;

switch (command) {
    case 'dev':
        await run('dev', args);
        break;
    case 'build':
        await build(args);
        break;
    case 'sync':
        await sync(args);
        break;
    case 'index':
        await indexCommand(root, args);
        break;
    case 'worktree':
        await worktreeCommand(root, args);
        break;
    case 'licenses':
        await licensesCommand(root, args);
        break;
    case 'mobile':
        await mobile(args);
        break;
    case 'server':
        await serverCommand(root, args);
        break;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
        console.log(HELP);
        break;
    default:
        console.error(`Unknown command: ${command}\n`);
        console.error(HELP);
        process.exit(1);
}

async function mobile([action, ...rest]: string[]): Promise<void> {
    const scripts: Record<string, string> = {
        dev: 'dev',
        build: 'build',
        sync: 'cap:sync',
        ios: 'cap:ios',
        android: 'cap:android',
    };
    const script = action && Object.hasOwn(scripts, action) ? scripts[action] : undefined;
    if (!script) {
        console.error('Usage: ./clowdy mobile <dev|build|sync|ios|android>');
        process.exit(1);
    }
    await run(script, rest, 'apps/mobile');
}

async function build([os, ...rest]: string[]): Promise<void> {
    const target = os ?? (process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : undefined);

    if ((target !== 'mac' && target !== 'win') || rest.length > 0) {
        console.error('Usage: ./clowdy build [mac|win]');
        process.exit(1);
    }

    // electron-builder builds macOS apps only on a Mac; Windows apps build anywhere.
    if (target === 'mac' && process.platform !== 'darwin') {
        console.error('A macOS build needs a Mac. `./clowdy build win` works here.');
        process.exit(1);
    }

    await run(target === 'mac' ? 'package' : 'package:win', []);
}

async function sync([resource, ...rest]: string[]): Promise<void> {
    if (resource !== 'icons') {
        console.error('Usage: ./clowdy sync icons [options] [pack ...]');
        process.exit(1);
    }

    await run('sync', rest, 'packages/icons');
}

/** Runs a script of a workspace (`apps/desktop` unless told otherwise) in the foreground and exits with its code. */
async function run(script: string, args: string[], workspace = 'apps/desktop'): Promise<void> {
    const child = Bun.spawn(['bun', 'run', script, ...args], {
        cwd: path.join(root, workspace),
        stdio: ['inherit', 'inherit', 'inherit'],
    });

    // The child shuts itself down on a signal; this waits for it and exits with its code.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal));

    process.exit(await child.exited);
}
