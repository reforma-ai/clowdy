import { NO_PROJECT_ICON } from '@clowdy/protocol';
import { makeAutoObservable, runInAction } from 'mobx';

import type { Project, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

/** What the daemon found in a project's main folder: the folder it looked in, and the icon as a `blob:` URL (`null`: it has none). */
interface FoundIcon {
    folder: string;
    url: string | null;
}

export interface ExternalProjectIcon {
    cacheKey: string;
    read: () => Promise<Blob | undefined>;
}

/** Whether the project shows a picture the person uploaded (a data URL), which needs no icon from its folder. */
function uploaded(project: Project): boolean {
    const { icon } = project.settings;

    return icon !== undefined && icon !== NO_PROJECT_ICON;
}

/**
 * The icons of the projects: the picture the person uploaded, which comes with the project, else the icon the daemon finds in the main
 * folder, read once per main folder while the app runs (`load`), else none, and the app draws the folder icon.
 */
export class ProjectIconsStore {
    /** By project. Kept while the app runs; a new main folder is read again. */
    private readonly found = new Map<ProjectId, FoundIcon>();
    /** The main folder each project is being read for, so a component asking while a read runs does not start another one. */
    readonly #reading = new Map<ProjectId, string>();

    readonly #transportFor: (projectId: ProjectId) => Transport;
    readonly #externalFor?: (projectId: ProjectId) => ExternalProjectIcon | undefined;

    constructor(
        transport: Transport | ((projectId: ProjectId) => Transport),
        externalFor?: (projectId: ProjectId) => ExternalProjectIcon | undefined
    ) {
        this.#transportFor = typeof transport === 'function' ? transport : () => transport;
        this.#externalFor = externalFor;
        makeAutoObservable(this);
    }

    /**
     * Whether the project needs the icon of its main folder: to show it, and for Settings to offer a reset when that favicon was hidden.
     * A project with a picture of its own and the personal space do not.
     */
    wantsFound(project: Project): boolean {
        return project.folders.length > 0 && !project.personal && !uploaded(project);
    }

    externalCacheKey(project: Project): string | undefined {
        if (project.personal || uploaded(project) || project.folders.length > 0) return undefined;
        return this.#externalFor?.(project.id)?.cacheKey;
    }

    async loadExternal(projectId: ProjectId, cacheKey: string): Promise<void> {
        const external = this.#externalFor?.(projectId);
        if (!external || external.cacheKey !== cacheKey) return;
        await this.#loadWithKey(projectId, cacheKey, external.read);
    }

    /**
     * Reads the icon of the project's main folder, unless it was read for that folder already or is being read. A read that fails leaves
     * nothing, so the next component that asks tries again.
     */
    async load(projectId: ProjectId, folder: string): Promise<void> {
        await this.#loadWithKey(projectId, folder, () => this.#transportFor(projectId).getProjectIcon(projectId));
    }

    async #loadWithKey(projectId: ProjectId, cacheKey: string, read: () => Promise<Blob | undefined>): Promise<void> {
        if (this.found.get(projectId)?.folder === cacheKey) {
            // The project is back on the folder it had: a read for the folder it had in between is out of date.
            this.#reading.delete(projectId);

            return;
        }

        if (this.#reading.get(projectId) === cacheKey) return;

        this.#reading.set(projectId, cacheKey);

        let url: string | null | undefined;

        try {
            const blob = await read();

            url = blob ? URL.createObjectURL(blob) : null;
        } catch {
            url = undefined;
        }

        // The source changed while this read ran: the newer read keeps the answer.
        if (this.#reading.get(projectId) !== cacheKey) {
            if (url) URL.revokeObjectURL(url);

            return;
        }

        this.#reading.delete(projectId);

        if (url === undefined) return;

        runInAction(() => {
            const before = this.found.get(projectId)?.url;

            if (before) URL.revokeObjectURL(before);

            this.found.set(projectId, { folder: cacheKey, url });
        });
    }

    /** The icon found in the project's main folder: a `blob:` URL, `null` when it has none, `undefined` until answered. */
    foundIcon(project: Project): string | null | undefined {
        const found = this.found.get(project.id);
        const key = project.folders[0]?.path ?? this.#externalFor?.(project.id)?.cacheKey;
        return found && key !== undefined && found.folder === key ? found.url : undefined;
    }

    /**
     * The picture the project shows: the one the person uploaded, else the one found in its main folder. `undefined` means the folder icon:
     * no picture, one not read yet, an icon the person removed (`NO_PROJECT_ICON`), and the personal space.
     */
    src(project: Project): string | undefined {
        if (project.personal || project.settings.icon === NO_PROJECT_ICON) return undefined;

        return project.settings.icon ?? this.foundIcon(project) ?? undefined;
    }
}
