import type { GitHubToolId } from '@clowdy/protocol';

/** What runs when the person presses Install: a program with its arguments, and the line they would type for it. */
export interface InstallPlan {
    program: string;
    args: string[];
    /** The command line as a person would type it, for the button's tooltip. */
    command: string;
    /**
     * The command only asks the system to do the work and ends (macOS shows a window for the command line tools): the install is over when the program answers, not when the command
     * ends.
     */
    dialog?: true;
}

/** What the plans need to know of the machine the daemon runs on. */
export interface Machine {
    platform: NodeJS.Platform;
    /** The daemon runs as root: no `sudo` in front of a package manager. */
    root: boolean;
    /** Where a program is on the search path, nothing when it is not there. */
    which: (name: string) => string | undefined;
}

/** The names a tool has in a package manager, where they are not `gh` and `git`. */
const PACKAGES: Record<string, Record<GitHubToolId, string>> = {
    'apt-get': { gh: 'gh', git: 'git' },
    dnf: { gh: 'gh', git: 'git' },
    pacman: { gh: 'github-cli', git: 'git' },
    zypper: { gh: 'gh', git: 'git' },
    apk: { gh: 'github-cli', git: 'git' },
};

/** The package manager's install line without the `sudo`, as each documents it for a script: no question asked. */
const LINUX_INSTALL: Record<string, (name: string) => string> = {
    'apt-get': name => `apt-get install -y ${name}`,
    dnf: name => `dnf install -y ${name}`,
    pacman: name => `pacman -S --needed --noconfirm ${name}`,
    zypper: name => `zypper --non-interactive install ${name}`,
    apk: name => `apk add ${name}`,
};

/** winget's ids of the two programs (`winget search GitHub.cli`, `Git.Git`). */
const WINGET: Record<GitHubToolId, string> = { gh: 'GitHub.cli', git: 'Git.Git' };

/** Homebrew's formulae: both have one of the same name. */
const BREW: Record<GitHubToolId, string> = { gh: 'gh', git: 'git' };

/**
 * How `tool` is installed on this machine, with what the machine has: Homebrew on macOS (and the command line tools of the system for `git` where there is no Homebrew), winget on
 * Windows, the distribution's package manager on Linux. Nothing where there is none, which is a person's job with the tool's guide: no script from the internet is run, and no
 * package source is added. A package manager that the distribution's repositories do not serve the package from (an old release without `gh`) fails in the terminal the person
 * watches, with its own words.
 */
export function installPlan(tool: GitHubToolId, machine: Machine): InstallPlan | undefined {
    const { platform, root, which } = machine;

    if (platform === 'darwin') {
        const brew = which('brew');

        if (brew) return { program: brew, args: ['install', BREW[tool]], command: `brew install ${BREW[tool]}` };

        // Where there is no Homebrew the system's command line tools carry `git`; they are installed from a window of macOS, which `xcode-select --install` opens.
        const xcode = tool === 'git' ? (which('xcode-select') ?? '/usr/bin/xcode-select') : undefined;

        return xcode
            ? { program: xcode, args: ['--install'], command: 'xcode-select --install', dialog: true }
            : undefined;
    }

    if (platform === 'win32') {
        const winget = which('winget');
        const args = [
            'install',
            '--id',
            WINGET[tool],
            '--exact',
            '--source',
            'winget',
            '--accept-package-agreements',
            '--accept-source-agreements',
        ];

        return winget ? { program: winget, args, command: ['winget', ...args].join(' ') } : undefined;
    }

    const manager = Object.keys(LINUX_INSTALL).find(name => which(name));

    if (!manager) return undefined;

    const sudo = root ? '' : which('sudo') ? 'sudo ' : undefined;

    // Not root, and no way to become it: the package manager would only refuse.
    if (sudo === undefined) return undefined;

    const install = `${sudo}${LINUX_INSTALL[manager]!(PACKAGES[manager]![tool])}`;
    // Debian's lists are often empty on a new machine: they are read first. The other managers read theirs by themselves.
    const command = manager === 'apt-get' ? `${sudo}apt-get update && ${install}` : install;
    const shell = which('sh') ?? '/bin/sh';

    return { program: shell, args: ['-c', command], command };
}
