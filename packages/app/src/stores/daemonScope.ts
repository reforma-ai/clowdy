import { useOptionalPlaceTransport } from '../daemon/usePlaceTransport';
import { useRootStore } from './hooks';

import type { CommandInput, Transport } from '../daemon/transport';
import type { RootStore } from './RootStore';

/** The transport bound by a surrounding scope (e.g. a device switcher in Settings), falling back to the local daemon. */
export function useTargetTransport(): Transport {
    const root = useRootStore();
    return useOptionalPlaceTransport() ?? root.transport;
}

/** Sends a command to the session owning `transport`, keeping local UI commands visible to root observers. */
export function daemonCommand(root: RootStore, transport: Transport, input: CommandInput) {
    return root.sessionForTransport(transport)?.kind === 'local'
        ? root.command(input)
        : root.commandFor(transport, input);
}

/** Refreshes agents on `transport`, routing local calls through `root.refreshAgents`. */
export function daemonRefreshAgents(root: RootStore, transport: Transport) {
    const session = root.sessionForTransport(transport);
    return session?.kind === 'local' ? root.refreshAgents() : root.refreshAgentsFor(transport);
}

/** Reads the reactive agents list and status for `transport`. */
export function daemonAgentsState(root: RootStore, transport: Transport) {
    return root.agentsFor({ transport });
}

/** Reads the model list store for `transport`. */
export function daemonModels(root: RootStore, transport: Transport) {
    return root.sessionForTransport(transport)?.models ?? root.modelsFor({ transport });
}

/** Reads the GitHub setup store for `transport`. */
export function daemonGitHub(root: RootStore, transport: Transport) {
    return root.sessionForTransport(transport)?.github ?? root.githubFor(transport);
}

/** Reads the GitLab setup store for `transport`. */
export function daemonGitLab(root: RootStore, transport: Transport) {
    return root.sessionForTransport(transport)?.gitlab ?? root.gitlabFor(transport);
}

/** Reads the project list for `transport`. */
export function daemonProjects(root: RootStore, transport: Transport) {
    return root.sessionForTransport(transport)?.projects ?? root.projectsFor(transport);
}

/** The worktree default of this device, never another device's setting. */
export function daemonWorktreeStart(root: RootStore, transport: Transport) {
    return root.sessionForTransport(transport)?.worktreeStart ?? 'base';
}

/** The permissions profiles of the daemon that will run the chat. */
export function daemonAutopilotProfiles(root: RootStore, transport: Transport) {
    return root.sessionForTransport(transport)?.autopilotProfiles ?? {};
}
