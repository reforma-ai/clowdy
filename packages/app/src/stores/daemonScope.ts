import { useOptionalPlaceTransport } from '../daemon/usePlaceTransport';
import { useRootStore } from './hooks';

import type { CommandInput, Transport } from '../daemon/transport';
import type { RootStore } from './RootStore';

/** The transport bound by a surrounding scope (e.g. a device switcher in Settings), falling back to the local daemon. */
export function useTargetTransport(): Transport {
    const root = useRootStore();
    return useOptionalPlaceTransport() ?? root.transport;
}

/** Sends a command to `transport`, routing local calls through `root.command` so local UI and spies observe them. */
export function daemonCommand(root: RootStore, transport: Transport, input: CommandInput) {
    return transport !== root.transport && typeof root.commandFor === 'function'
        ? root.commandFor(transport, input)
        : root.command(input);
}

/** Refreshes agents on `transport`, routing local calls through `root.refreshAgents`. */
export function daemonRefreshAgents(root: RootStore, transport: Transport) {
    return transport !== root.transport && typeof root.refreshAgentsFor === 'function'
        ? root.refreshAgentsFor(transport)
        : root.refreshAgents();
}

/** Reads the reactive agents list and status for `transport`. */
export function daemonAgentsState(root: RootStore, transport: Transport) {
    if (transport !== root.transport && typeof root.agentsFor === 'function') return root.agentsFor({ transport });

    return {
        agents: root.agents,
        status: root.agentsStatus,
        error: root.agentsError,
        refresh: () => root.refreshAgents(),
    };
}

/** Reads the model list store for `transport`. */
export function daemonModels(root: RootStore, transport: Transport) {
    return transport !== root.transport && typeof root.modelsFor === 'function'
        ? root.modelsFor({ transport })
        : root.models;
}

/** Reads the GitHub setup store for `transport`. */
export function daemonGitHub(root: RootStore, transport: Transport) {
    return transport !== root.transport && typeof root.githubFor === 'function'
        ? root.githubFor(transport)
        : root.github;
}

/** Reads the GitLab setup store for `transport`. */
export function daemonGitLab(root: RootStore, transport: Transport) {
    return transport !== root.transport && typeof root.gitlabFor === 'function'
        ? root.gitlabFor(transport)
        : root.gitlab;
}

/** Reads the project list for `transport`. */
export function daemonProjects(root: RootStore, transport: Transport) {
    return transport !== root.transport && typeof root.projectsFor === 'function'
        ? root.projectsFor(transport)
        : root.projects;
}
