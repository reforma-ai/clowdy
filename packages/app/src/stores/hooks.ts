import { createContext, use, useEffect } from 'react';

import { useBoundPlaceTransport, useOptionalPlaceTransport } from '../daemon/usePlaceTransport';

import type { AgentInfo, BackendBrowserOrganization, Chat, Project, RunId } from '@clowdy/protocol';
import type { AgentModelList } from './ModelsStore';
import type { ProjectState } from './ProjectState';
import type { RootStore } from './RootStore';
import type { RunStream } from './StreamStore';
import type { ProjectUi } from './UiStore';

const RootStoreContext = createContext<RootStore | null>(null);
const ProjectContext = createContext<ProjectState | null>(null);
const ProjectUiContext = createContext<ProjectUi | null>(null);

export const RootStoreProvider = RootStoreContext.Provider;
export const ProjectProvider = ProjectContext.Provider;
export const ProjectUiProvider = ProjectUiContext.Provider;

export function useOptionalRootStore(): RootStore | null {
    return use(RootStoreContext);
}

export function useRootStore(): RootStore {
    const root = use(RootStoreContext);

    if (!root) throw new Error('useRootStore needs a RootStoreProvider');

    return root;
}

/** The selected project. Screens render only while one is selected and loaded, so this does not return nothing. */
export function useProjectState(): ProjectState {
    const override = use(ProjectContext);
    const root = useRootStore();
    const project = override ?? root.selectedProject;

    if (!project) throw new Error('No space is selected');

    return project;
}

/** The selected project when a stream is rendered inside the app; standalone previews may have none. */
export function useOptionalProjectState(): ProjectState | undefined {
    const override = use(ProjectContext);
    const root = use(RootStoreContext);

    return override ?? root?.selectedProject;
}

/** What the selected project's window shows: the section, and what is selected in it. */
export function useProjectUi(): ProjectUi {
    const root = useRootStore();
    const uiOverride = use(ProjectUiContext);
    if (uiOverride) return uiOverride;
    const override = use(ProjectContext);

    const projectId = override?.id ?? root.selectedProjectId;
    if (!projectId) throw new Error('No space is selected');

    return root.projectUi(projectId);
}

/** A run's stream, fetched on first use and kept current by the event feed while the component shows it. */
export function useRunStream(runId: RunId | undefined): RunStream | undefined {
    const root = useRootStore();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const streams = typeof root.streamsFor === 'function' ? root.streamsFor({ transport }) : root.streams;
    const runStream = runId ? streams.of(runId) : undefined;

    useEffect(() => {
        if (!runStream) return;

        const release = streams.hold(runStream);

        void runStream.load();

        return release;
    }, [streams, runStream]);

    return runStream;
}

/** A chat's stream: the stream of its orchestrator run. Nothing until the first message starts the run. */
export function useChatStream(chat: Chat | undefined): RunStream | undefined {
    return useRunStream(chat?.orchestratorRunId);
}

/** The agents the daemon knows, kept current by the event feed. `status` is `loading` until the first answer and `failed` when the last fetch failed. */
export function useAgents(): {
    agents: AgentInfo[];
    status: RootStore['agentsStatus'];
    error: string;
    refresh: () => Promise<void>;
} {
    const root = useRootStore();
    const transport = useBoundPlaceTransport();
    if (transport && typeof root.agentsFor === 'function') return root.agentsFor({ transport });

    return {
        agents: root.agents,
        status: root.agentsStatus,
        error: root.agentsError,
        refresh: () => root.refreshAgents(),
    };
}

/** The models an agent offers on the active place's daemon, read the first time a component asks. */
export function useAgentModels(agentId: string | undefined): AgentModelList | undefined {
    const root = useRootStore();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const models = typeof root.modelsFor === 'function' ? root.modelsFor({ transport }) : root.models;
    const list = agentId ? models.of(agentId) : undefined;

    useEffect(() => {
        void list?.load();
    }, [list]);

    return list;
}

/**
 * The picture a project shows in place of the folder icon (`ProjectIconsStore.src`), or `undefined` for the folder icon. Asks the daemon
 * for the icon of the main folder the first time a component needs it.
 */
export function useProjectIcon(project: Project): string | undefined {
    const icons = useRootStore().projectIcons;
    const folder = project.folders[0]?.path;
    const wanted = icons.wantsFound(project);
    const externalKey = icons.externalCacheKey(project);

    useEffect(() => {
        if (wanted && folder !== undefined) void icons.load(project.id, folder);
        else if (externalKey !== undefined) void icons.loadExternal(project.id, externalKey);
    }, [icons, project.id, folder, wanted, externalKey]);

    return icons.src(project);
}

export type OrganizationIconSubject = Pick<BackendBrowserOrganization, 'personal' | 'name'> & {
    id?: string;
    iconUpdatedAt?: number | null;
};

/**
 * The uploaded favicon an organization shows, or `undefined` when it is Personal, has no custom icon, or is still loading.
 * Safe to call without a `RootStoreProvider` (falls back to `undefined`).
 */
export function useOrganizationIcon(organization: OrganizationIconSubject, connectionId?: string): string | undefined {
    const root = useOptionalRootStore();
    const teamId = organization.id;
    const iconUpdatedAt = organization.personal ? null : organization.iconUpdatedAt;
    const resolvedConnectionId = connectionId ?? (teamId ? root?.organizationIconConnectionId(teamId) : undefined);
    const connectionStatus = resolvedConnectionId
        ? root?.backends?.connectionOf(resolvedConnectionId)?.status
        : undefined;
    const cacheKey = iconUpdatedAt != null ? String(iconUpdatedAt) : undefined;
    const icons = root?.organizationIcons;

    useEffect(() => {
        if (!icons || !resolvedConnectionId || !teamId) return;
        if (iconUpdatedAt === null) {
            icons.clear(resolvedConnectionId, teamId);
            return;
        }
        if (cacheKey !== undefined && (connectionStatus === undefined || connectionStatus === 'connected')) {
            void icons.load(resolvedConnectionId, teamId, cacheKey);
        }
    }, [icons, resolvedConnectionId, connectionStatus, teamId, iconUpdatedAt, cacheKey]);

    if (!icons || !resolvedConnectionId || !teamId || cacheKey === undefined) return undefined;
    return icons.src(resolvedConnectionId, teamId, cacheKey);
}
