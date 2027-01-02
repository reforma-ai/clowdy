import { parseEnrolledDaemonId } from '@clowdy/app/bridge/daemons';
import { backends } from '@clowdy/app/features/backends';
import { showNotice } from '@clowdy/app/root';
import { RootStore } from '@clowdy/app/stores';
import { accountPreferences } from '@clowdy/app/stores/accountPreferences';
import { devicePreferences } from '@clowdy/app/stores/devicePreferences';

import { type DemoDevice, DemoTransport } from './DemoTransport';
import { type DemoCloud, demoBackends } from './demoBackends';

export interface DemoWorld {
    cloud: DemoCloud;
    computer: DemoDevice;
    /** The other devices, by the machine's id. One that is offline has none. */
    devices: Record<string, DemoDevice>;
    /** The Space and the chat on show first. */
    start: { projectId: string; chatId: string };
}

export interface Demo {
    root: RootStore;
    computer: DemoTransport;
    devices: Record<string, DemoTransport>;
}

/** The project that each chat is on show under: a Space of another device is under the project that the same Space has on this computer. */
export function projectsOf({ computer, devices }: DemoWorld): Map<string, string> {
    return new Map(
        [computer, ...Object.values(devices)].flatMap(({ data, links }) =>
            data.chats.map(({ id, projectId }) => {
                const spaceId = links.find(link => link.projectId === projectId)?.spaceId;

                return [id, computer.links.find(link => link.spaceId === spaceId)?.projectId ?? projectId] as const;
            })
        )
    );
}

/** Boots the app's `RootStore` over the scenario, as `createDesktopRoot` does over the daemons. */
export async function bootDemo(world: DemoWorld, wanted?: string): Promise<Demo> {
    const wantedProject = wanted === undefined ? undefined : projectsOf(world).get(wanted);
    const { projectId, chatId } =
        wanted !== undefined && wantedProject !== undefined
            ? { projectId: wantedProject, chatId: wanted }
            : world.start;
    const computer = new DemoTransport(world.computer, { isLocal: true });
    const devices = Object.fromEntries(
        Object.entries(world.devices).map(([id, device], index) => [
            id,
            new DemoTransport(device, { isLocal: false, firstId: (index + 1) * 10_000 }),
        ])
    );
    const bridge = demoBackends(world.cloud);

    // The reads below go through `backends`, so the first screen already has the devices and organizations.
    const started = backends.start(bridge, computer);
    await started.loaded;

    const root = new RootStore(computer, {
        notify: showNotice,
        backends,
        ensureWorkspace: bridge.ensureWorkspace,
        createEnrolledTransport: ({ daemonId }) => {
            const machineId = parseEnrolledDaemonId(daemonId)?.machineId ?? '';
            const device = devices[machineId];
            if (!device) throw new Error('This device is offline');

            return device;
        },
    });

    // In its own Space alone: `initialUi` would open it in every Space, and one with no chats could not start its first.
    root.ui.forProject(projectId).openChat(chatId);

    root.watchLinks();
    root.startSharedRefresh();
    root.scheduleSharedRefresh({ directory: true });
    accountPreferences.start(backends);
    devicePreferences.start(root);
    await root.load();
    // The Spaces of every organization are known before one is chosen.
    await root.refreshSharedSpaces();
    root.selectProject(projectId, { instant: true });

    return { root, computer, devices };
}
