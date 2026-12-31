import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { GitFolder } from '@clowdy/icons/14';
import { makeAutoObservable, observable, runInAction } from 'mobx';

import { type CloneFailure, CloneJob } from '../../shell/cloneJob';
import { showGitFailure } from '../changes/GitFailureDialog';
import { openGitSetupModal } from '../changes/GitSetupModal';
import { gitFactsOf } from '../changes/gitFacts';
import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { refreshFolderGit } from '../openWith/useFolderGit';
import { worktreeCache } from '../worktrees/worktreeCache';
import { presentCloneError } from './cloneErrorCopy';

import type { FolderId, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores/RootStore';

/** A folder of a Space with its place on a device, whose repository is not in it yet. */
export interface FolderClone {
    transport: Transport;
    projectId: ProjectId;
    folderId: FolderId;
    name: string;
    url: string;
    path: string;
    /** Other files are in the folder: they go to a folder beside it first. */
    moveAside?: boolean;
    /** Owning store and device label, used to open the in-flow Git setup modal when cloning needs credentials. */
    root?: RootStore | null;
    deviceName?: string;
}

interface Running {
    job: CloneJob;
    /** Whether the repository is there, once the clone has ended. */
    done: Promise<boolean>;
}

const keyOf = (projectId: ProjectId, folderId: FolderId) => `${projectId}/${folderId}`;

/**
 * The clones into the folders of Spaces. They belong to the app and not to the window that started them: the folders window can close and another Space can open while they run.
 * Everything that shows a folder reads from here whether it is being cloned and what went wrong.
 */
class SpaceClones {
    private readonly running = observable.map<string, Running>({}, { deep: false });
    private readonly failures = observable.map<string, CloneFailure & { path: string }>({}, { deep: false });

    constructor() {
        makeAutoObservable(this, {}, { autoBind: true });
    }

    isRunning(projectId: ProjectId, folderId: FolderId): boolean {
        return this.running.has(keyOf(projectId, folderId));
    }

    jobOf(projectId: ProjectId, folderId: FolderId): CloneJob | undefined {
        return this.running.get(keyOf(projectId, folderId))?.job;
    }

    /** Why the last clone of a folder failed; nothing once the folder is somewhere else. */
    failureOf({ projectId, folderId, path }: FolderClone): CloneFailure | undefined {
        const failure = this.failures.get(keyOf(projectId, folderId));
        return failure?.path === path ? failure : undefined;
    }

    cancel(projectId: ProjectId, folderId: FolderId): void {
        this.running.get(keyOf(projectId, folderId))?.job.cancel();
    }

    /** Clones one folder, or waits for its clone that runs already. Answers whether the repository is there. */
    clone(item: FolderClone): Promise<boolean> {
        const key = keyOf(item.projectId, item.folderId);
        const running = this.running.get(key);
        if (running) return running.done;

        this.failures.delete(key);
        const job = new CloneJob(
            item.transport,
            { url: item.url, path: item.path, ...(item.moveAside && { moveAside: true as const }) },
            { isQuiet: true }
        );
        const done = this.finish(item, job);
        this.running.set(key, { job, done });
        return done;
    }

    private async finish(item: FolderClone, job: CloneJob): Promise<boolean> {
        const { projectId, folderId, transport } = item;
        const key = keyOf(projectId, folderId);
        const progress = toast.progress({
            title: m.desktop_settings_clone_pending(),
            icon: GitFolder,
            initialValue: null,
            phase: () => {
                const { label, percent } = job.getSnapshot();
                return percent === undefined ? label : `${label} ${percent}%`;
            },
            cancel: { label: m.common_cancel(), onPress: () => job.cancel() },
        });
        const stop = job.subscribe(() => progress.update(null));
        const path = await job.result;
        stop();
        const { failure } = job;
        if (failure) runInAction(() => this.failures.set(key, { ...failure, path: item.path }));
        // Clear any stale pre-clone git answer (such as `isRepository: false`) before setup state clears.
        if (path !== undefined) worktreeCache(transport).invalidateRepository(projectId, folderId);
        // The folder says what it needs until it is read again, so the clone shows as running until then.
        await projectsInfoOf(transport).refreshProject(projectId, { coalesce: false });
        gitFactsOf(transport).refresh({ projectId, folderId });
        refreshFolderGit(projectId, folderId);
        runInAction(() => this.running.delete(key));
        progress.close();

        if (path !== undefined)
            toast.success({
                title: m.desktop_settings_clone_succeeded(),
                message: job.movedTo ? m.desktop_space_folders_moved_to({ path: job.movedTo }) : path,
            });
        if (failure) this.showFailure(item, failure);
        return path !== undefined;
    }

    private showFailure(item: FolderClone, failure: CloneFailure): void {
        const presented = presentCloneError(failure);
        if (presented.setupProblem)
            openGitSetupModal({
                root: item.root,
                transport: item.transport,
                deviceName: item.deviceName,
                failure,
                url: item.url,
                onRetry: () => void this.clone(item),
            });
        else if (presented.githubAccess)
            showGitFailure(m.desktop_settings_clone_failed(), failure, undefined, item.transport);
        else
            toast.error({
                title: m.desktop_space_folders_clone_failed({ name: item.name }),
                message: presented.message,
                timeout: 10_000,
            });
    }
}

export const spaceClones = new SpaceClones();
