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

/** A clone that waits for its turn has no job yet. */
interface Running {
    job?: CloneJob;
    isCancelled?: boolean;
    done: Promise<boolean>;
    finish: (made: boolean) => void;
}

const AT_ONCE = 3;

const keyOf = (projectId: ProjectId, folderId: FolderId) => `${projectId}/${folderId}`;

/**
 * The clones into the folders of Spaces. They belong to the app and not to the window that started them: the folders window can close and another Space can open while they run.
 * Everything that shows a folder reads from here whether it is being cloned and what went wrong.
 */
export class SpaceClones {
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
        const key = keyOf(projectId, folderId);
        const entry = this.running.get(key);
        if (!entry) return;
        entry.isCancelled = true;
        if (entry.job) entry.job.cancel();
        else {
            this.running.delete(key);
            entry.finish(false);
        }
    }

    /** Clones one folder, or waits for its clone that runs already. Answers whether the repository is there. */
    async clone(item: FolderClone): Promise<boolean> {
        const [made] = await this.cloneAll([item]);
        return made === true;
    }

    /** Clones the folders, a few at a time, with one notification for all of them. */
    async cloneAll(items: readonly FolderClone[]): Promise<boolean[]> {
        const fresh = items.filter(item => !this.isRunning(item.projectId, item.folderId));
        if (fresh.length) this.start(fresh);
        return Promise.all(
            items.map(item => this.running.get(keyOf(item.projectId, item.folderId))?.done ?? Promise.resolve(false))
        );
    }

    private start(items: readonly FolderClone[]): void {
        const queue = [...items];
        /** The entries of this start: a folder whose clone was cancelled while it waited may have been started again since. */
        const entries = new Map<FolderClone, Running>();
        const failed: { item: FolderClone; failure: CloneFailure }[] = [];
        const active = new Map<FolderClone, CloneJob>();
        const made: { path: string; movedTo?: string }[] = [];
        let ended = 0;

        for (const item of items) {
            const key = keyOf(item.projectId, item.folderId);
            this.failures.delete(key);
            const { promise: done, resolve: finish } = Promise.withResolvers<boolean>();
            const entry: Running = { done, finish };
            entries.set(item, entry);
            this.running.set(key, entry);
        }

        const progress = toast.progress({
            title: items.length === 1 ? m.desktop_settings_clone_pending() : m.desktop_space_folders_cloning(),
            icon: GitFolder,
            total: 100,
            initialValue: null,
            format: () => {
                const [first] = active;
                if (!first) return '';
                const { label, percent } = first[1].getSnapshot();
                const step = percent === undefined ? label : `${label} ${percent}%`;
                return items.length === 1
                    ? step
                    : `${m.desktop_space_folders_cloning_count({ done: ended, total: items.length })}. ${first[0].name}: ${step}`;
            },
            cancel: {
                label: m.common_cancel(),
                onPress: () => {
                    for (const item of items) {
                        const key = keyOf(item.projectId, item.folderId);
                        if (this.running.get(key) === entries.get(item)) this.cancel(item.projectId, item.folderId);
                    }
                },
            },
        });
        const show = () => {
            const percents = [...active.values()].map(job => job.getSnapshot().percent);
            const isKnown = ended > 0 || percents.some(percent => percent !== undefined);
            const sum = percents.reduce<number>((total, percent) => total + (percent ?? 0), ended * 100);
            progress.update(isKnown ? Math.round(sum / items.length) : null);
        };

        const run = async (item: FolderClone) => {
            const { projectId, folderId, transport } = item;
            const key = keyOf(projectId, folderId);
            const entry = entries.get(item)!;
            let path: string | undefined;

            if (!entry.isCancelled) {
                const job = new CloneJob(
                    transport,
                    { url: item.url, path: item.path, ...(item.moveAside && { moveAside: true as const }) },
                    { isQuiet: true }
                );
                active.set(item, job);
                const started = { ...entry, job };
                entries.set(item, started);
                runInAction(() => this.running.set(key, started));
                const stop = job.subscribe(show);
                path = await job.result;
                stop();
                active.delete(item);
                const { failure } = job;
                if (failure) {
                    failed.push({ item, failure });
                    runInAction(() => this.failures.set(key, { ...failure, path: item.path }));
                }
                if (path !== undefined) made.push({ path, movedTo: job.movedTo });
                // The folder says what it needs until it is read again, so the clone shows as running until then.
                await projectsInfoOf(transport).refreshProject(projectId, { coalesce: false });
                gitFactsOf(transport).refresh({ projectId, folderId });
                refreshFolderGit(projectId, folderId);
            }
            ended++;
            show();
            runInAction(() => {
                if (this.running.get(key) === entries.get(item)) this.running.delete(key);
            });
            entry.finish(path !== undefined);
        };
        const work = async () => {
            for (let item = queue.shift(); item; item = queue.shift()) await run(item);
        };

        void Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, work)).then(() => {
            progress.close();
            const moved = made.flatMap(({ movedTo }) => movedTo ?? []);
            if (made.length)
                toast.success({
                    title:
                        made.length === 1
                            ? m.desktop_settings_clone_succeeded()
                            : m.desktop_space_folders_cloned({ count: made.length }),
                    message: moved.length
                        ? m.desktop_space_folders_moved_to({ path: moved.join(', ') })
                        : made.length === 1
                          ? made[0]!.path
                          : undefined,
                });
            for (const { item, failure } of failed) {
                const presented = presentCloneError(failure);
                if (items.length === 1 && presented.setupProblem) {
                    openGitSetupModal({
                        root: item.root,
                        transport: item.transport,
                        deviceName: item.deviceName,
                        failure,
                        url: item.url,
                        onRetry: () => void this.clone(item),
                    });
                } else if (items.length === 1 && presented.githubAccess) {
                    showGitFailure(m.desktop_settings_clone_failed(), failure, undefined, item.transport);
                } else {
                    toast.error({
                        title: m.desktop_space_folders_clone_failed({ name: item.name }),
                        message: presented.message,
                        timeout: 10_000,
                    });
                }
            }
        });
    }
}

export const spaceClones = new SpaceClones();
