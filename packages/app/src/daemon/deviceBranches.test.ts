import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A feature works the same on this computer and on any other device: both are a connection to a daemon. Code that asks "is this the local one" is how the two copies
 * of one feature came to be, and to drift apart. So it may stand only in the files below, on at most that many lines, each file with its reason.
 *
 * A failure here usually means the code should take the device's transport, session or ID from its caller and ask `transport.capabilities` what the device can do.
 * When the difference is real (a program of this computer's system, authorization, offline state), add the file or raise its number, and say why. Lower a number when
 * you remove a branch.
 */
const SPECIAL =
    /\bisLocal\b|\bprimaryId\b|\bLOCAL_DAEMON_ID\b|\bparseEnrolledDaemonId\b|\bprimarySession\b|kind === 'local'/;

const ALLOWED: Record<string, readonly [lines: number, why: string]> = {
    'bridge/daemons.ts': [3, 'Defines the ID of this computer and reads the IDs of the others.'],
    'daemon/channelConfig.ts': [4, 'Turns the kind of a connection into capabilities, which the rest of the app asks.'],
    'daemon/config.ts': [5, 'The transport of a window with no daemon says which kind it stands for.'],
    'daemon/fixtureTransport.ts': [1, "Fixtures stand for this computer's daemon."],
    'daemon/httpTransport.ts': [
        26,
        'Holds the kind of its connection, and asks to update another device that refuses a new request.',
    ],
    'daemon/registry.ts': [
        22,
        'Keeps local, account and direct SSH transports, pausing all remote routes while this computer remains available.',
    ],
    'daemon/transport.ts': [2, 'Declares the fields.'],
    'daemon/usePlaceTransport.ts': [1, 'Outside a place, the default device.'],
    'features/agents/AgentList.tsx': [
        6,
        'This computer keeps its unlabelled sidebar group and stays visible while other devices are paused. Rows are told whose binding they show.',
    ],
    'features/agents/DeviceMenu.tsx': [
        9,
        'This computer has settings pages of its own, no sidebar header on desktop, and pausing the other devices leaves it on.',
    ],
    'features/agents/DraftChat.tsx': [1, 'The device select is hidden when this computer is the only choice.'],
    'features/agents/DraftMachineSelect.tsx': [
        3,
        'Other devices can be off limits to the agent, this computer cannot. The chip marks another device.',
    ],
    'features/agents/Screen.tsx': [
        4,
        'Other devices can be off limits to the agent; those that are offline are listed by the account. A chat names its device, except this computer.',
    ],
    'features/agents/WorktreeCardHeader.tsx': [1, 'A card without a device is of this computer.'],
    'features/agents/draftDeviceTarget.ts': [1, 'A missing folder is placed by the person on this computer.'],
    'features/agents/hiddenFoldersView.ts': [6, 'This computer comes first and has no header.'],
    'features/agents/syncingDevices.ts': [5, 'This computer comes first, and the title band names only the others.'],
    'features/agents/worktreeCards.ts': [
        3,
        'Carries the answer to the card header, and keys worktree names by the machine in the ID of a device.',
    ],
    'features/backends/MachinesPage.tsx': [
        3,
        'Identifies the daemon for the This device card and resolves enrolled IDs to the account records for rename and sharing.',
    ],
    'features/backends/useDevice.ts': [
        9,
        'A window without a daemon has no such device; other devices are marked remote and opened through an account or a direct SSH tunnel.',
    ],
    'features/browser/HostedBrowserPage.tsx': [1, 'localhost of another device needs a tunnel.'],
    'features/browser/deviceBrowser.ts': [2, 'Pages of another device open on its network, never in the local tabs.'],
    'features/changes/gitAutoSync.ts': [2, 'A choice an older version kept in this window belongs to this computer.'],
    'features/changes/gitSmartMode.ts': [2, 'A choice an older version kept in this window belongs to this computer.'],
    'features/changes/sourceControlPreferences.ts': [
        3,
        'A choice an older version kept in this window belongs to this computer.',
    ],
    'features/chats/ConversationView.tsx': [1, 'Retry reconnects another device.'],
    'features/chats/pastedFiles.ts': [1, "Files of this system's clipboard have a path only here."],
    'features/files/FilesStore.ts': [1, "Files of this system's clipboard have a path only here."],
    'features/files/systemClipboard.ts': [1, "Files of this system's clipboard have a path only here."],
    'features/remote/useRemoteMode.ts': [4, 'Turns the kind of a connection into what a view may offer.'],
    'features/servers/serverActions.ts': [3, 'localhost of another device needs a tunnel.'],
    'features/settings/AboutPage.tsx': [
        3,
        "Separates this computer's app version from managed daemon release settings, including direct SSH sessions.",
    ],
    'features/settings/SettingsWindow.tsx': [
        1,
        'Shows release settings for managed daemon sessions, including direct SSH, separately from the desktop app.',
    ],
    'features/settings/WorktreesPage.tsx': [2, 'Names the device of a Space, except this computer.'],
    'features/settings/projects/ProjectFolders.tsx': [1, 'Which device is shown first.'],
    'features/settings/projects/SpaceFoldersEditor.tsx': [1, 'Which device is shown first.'],
    'features/settings/projects/projectActions.ts': [
        1,
        'The default when an older transport does not say whether the files are here.',
    ],
    'features/settings/projects/useProjectsInfo.ts': [1, 'A window without a daemon has no such source.'],
    'features/sidePanel/SidePanelContent.tsx': [
        1,
        'The Browser tab shows a page this computer opens, or one that is open on the other device.',
    ],
    'features/spaceFolders/SpaceFolderSetup.ts': [3, 'This computer is paired with the account by its own daemon.'],
    'features/spaceFolders/SpaceFolders.tsx': [
        2,
        'Folders are placed at start on this computer only. Another device is named in the error.',
    ],
    'features/spaceFolders/spacePlacement.tsx': [2, 'Folders are placed at start on this computer only.'],
    'features/tasks/commands.ts': [1, 'A Space on another device may have to be opened there first.'],
    'root.ts': [
        3,
        'Opens this computer and remote routes, reloading a daemon-less window only when its local daemon appears.',
    ],
    'shared/homeFolder.ts': [1, 'The home folder known before the first answer is the one of this computer.'],
    'shell/deviceStatusLabel.ts': [
        4,
        'Names the other devices that are connecting, checks backend presence for enrolled devices, and gives this computer a message of its own.',
    ],
    'stores/ActivityStore.ts': [16, 'Whose notifications and read marks a call without a device means.'],
    'stores/devicePreferences.ts': [
        4,
        'Only this computer gives its own choices to an account that has none, its branch prefix has a store of its own, and the desktop app updates it.',
    ],
    'stores/RootStore.ts': [
        108,
        'Manages local, account and direct SSH sessions, their navigation and handoff, keeping this computer unique and using it as the default where no device was chosen.',
    ],
    'stores/UiStore.ts': [
        9,
        'Read marks made before devices had their own belong to this computer. Settings open on it.',
    ],
    'stores/WorkspaceBinding.ts': [2, 'Carries the answer of the binding to file and terminal actions of this system.'],
};

const SRC = join(import.meta.dirname, '..');

function special(): Map<string, number> {
    const found = new Map<string, number>();
    for (const name of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
        const lines = readFileSync(join(SRC, name), 'utf8')
            .split('\n')
            .filter(line => SPECIAL.test(line)).length;
        if (lines) found.set(relative('.', name).replaceAll('\\', '/'), lines);
    }
    return found;
}

describe('code that treats this computer as a special device', () => {
    const found = special();

    it('stands only where the difference is real', () => {
        const grown = [...found].flatMap(([file, lines]) => {
            const allowed = ALLOWED[file]?.[0] ?? 0;
            return lines > allowed ? [`${file}: ${lines} lines, ${allowed} allowed`] : [];
        });
        expect(grown).toEqual([]);
    });

    it('is listed with its current number of lines', () => {
        const stale = Object.entries(ALLOWED).flatMap(([file, [allowed]]) => {
            const lines = found.get(file) ?? 0;
            return lines < allowed ? [`${file}: ${lines} lines, ${allowed} listed`] : [];
        });
        expect(stale).toEqual([]);
    });
});
