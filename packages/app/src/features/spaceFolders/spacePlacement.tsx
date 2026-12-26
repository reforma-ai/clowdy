import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observable, runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../stores';
import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { placementFailure, spaceFolderSetupConnection } from './SpaceFolders';

import type { BackendScope, WorkerSpaceFolderPlaceRequest } from '@clowdy/protocol';
import type { RootStore } from '../../stores/RootStore';

type Placement = { status: 'placing' } | { status: 'failed'; error: string };

const keyOf = ({ backendId, spaceId }: BackendScope) => JSON.stringify([backendId, spaceId]);

/**
 * Gives the folders of the Space that is open their places on this computer, so there is something to work in without setting anything up: again when the Space gets a folder, once
 * for each set of folders. Personal Spaces are left out, since their folder is the computer's own.
 */
class SpacePlacements {
    private readonly states = observable.map<string, Placement>({}, { deep: false });
    private readonly settled = new Map<string, string>();

    constructor(private readonly root: RootStore) {
        makeAutoObservable<this, 'root' | 'settled'>(this, { root: false, settled: false }, { autoBind: true });
    }

    of(space: BackendScope | undefined): Placement | undefined {
        return space && this.states.get(keyOf(space));
    }

    /** Why the folders of the open Space get no places here before the user does something. */
    get obstacle(): 'unpaired' | 'empty' | undefined {
        const { selectedProject: project, backends } = this.root;
        if (this.unreadable || !project?.source?.loaded || backends?.workerStatus !== 'ready') return undefined;
        if (!project.source.folders.size) return 'empty';
        return this.isPaired ? undefined : 'unpaired';
    }

    /** What keeps the folders of the open Space, or what this computer is connected to, from being read at all. */
    get unreadable(): string | undefined {
        const { selectedProject: project, backends } = this.root;
        if (!project?.source || project.source.loaded)
            return backends?.workerStatus === 'failed' ? m.desktop_space_folders_read_failed() : undefined;
        return project.source.unavailable;
    }

    private get isPaired(): boolean {
        const { root } = this;
        const space = root.selectedProject && root.spaceForUiProject(root.selectedProject.id);
        const connection = spaceFolderSetupConnection(root, space);
        return Boolean(
            space &&
                connection &&
                root.backends?.worker.memberships.some(
                    item => item.backendId === space.backendId && item.url === connection.url
                )
        );
    }

    /** What to ask the daemon for the Space that is open; nothing while it is not known yet, or cannot be placed here. */
    get request(): WorkerSpaceFolderPlaceRequest | undefined {
        const { root } = this;
        const project = root.selectedProject;
        const space = project && root.spaceForUiProject(project.id);
        if (!project || !space || project.project.personal || !project.source?.loaded || !this.isPaired)
            return undefined;
        const folders = [...project.source.folders.values()];
        if (!folders.length) return undefined;
        return {
            backendId: space.backendId,
            spaceId: space.spaceId,
            spaceName: project.project.name,
            folders: folders.map(({ id, name, git }) => ({ id, name, git: git && { url: git.url } })),
        };
    }

    async place(request: WorkerSpaceFolderPlaceRequest): Promise<void> {
        const key = keyOf(request);
        const wanted = JSON.stringify(request.folders);
        // A Space that has left this computer since then needs its places again.
        const isPlaced =
            this.states.has(key) || this.root.spaceFolderDeviceProject(request, this.root.daemons.primaryId);
        if ((this.settled.get(key) === wanted && isPlaced) || this.root.disposed) return;
        this.settled.set(key, wanted);
        this.states.set(key, { status: 'placing' });
        try {
            const { projectId } = await this.root.placeSpaceFolders(request);
            if (projectId) await projectsInfoOf(this.root.transport).refreshProject(projectId, { coalesce: false });
            if (this.settled.get(key) === wanted) runInAction(() => this.states.delete(key));
        } catch (error) {
            if (this.settled.get(key) !== wanted) return;
            this.settled.delete(key);
            runInAction(() => this.states.set(key, { status: 'failed', error: placementFailure(this.root, error) }));
        }
    }

    retry(): void {
        const { request } = this;
        if (this.unreadable) {
            void this.root.selectedProject?.source?.ensureLoaded();
            void this.root.backends?.refreshWorker();
        }
        if (request && this.of(request)?.status === 'failed') void this.place(request);
    }
}

const stores = new WeakMap<RootStore, SpacePlacements>();

export function spacePlacementsOf(root: RootStore): SpacePlacements {
    let store = stores.get(root);
    if (!store) {
        store = new SpacePlacements(root);
        stores.set(root, store);
    }
    return store;
}

export const SpacePlacement = observer(function SpacePlacement() {
    const placements = spacePlacementsOf(useRootStore());
    const { request } = placements;
    const key = request && JSON.stringify(request);

    // The request is a new object at every read, its text says when it changed.
    useEffect(() => {
        if (request) void placements.place(request);
    }, [placements, key]);

    useEffect(() => {
        window.addEventListener('focus', placements.retry);
        return () => window.removeEventListener('focus', placements.retry);
    }, [placements]);

    return null;
});
